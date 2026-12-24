# deepseek-search

**描述：** 通过 DeepSeek 官方 `/v1/tools/search` 按 query 搜索网页，返回标题、链接、摘要和可选的正文。它是 DeepSeek 的一个具体行为，不是通用搜索协议。

**假设：** 宿主在服务端提供 DeepSeek API key；能力不读取配置、环境变量或模型 profile。API key 只用于认证请求，不进入结果或错误消息。

**参数注意：** `localization` 是服务端要求的 IP 地址，不是地区码。当前服务端拒绝 `cn` 这类非 IP 值；参考实现只修剪后透传，不在本地校验 IP。非法值仍按 `search_failed` 返回，带 HTTP 状态和提供方说明。宿主给模型的 schema 描述与工具准则必须明确写出：**这是 IP 地址、不是地区码；非 IP 值（如 `cn`）会被服务端拒绝并返回 `search_failed`**，不能只写“本地化参数”或只含糊写“IP 地址”而省略“不是地区码/会被拒”。

文件地图：`README.md`（描述、验收契约、证据边界）；`reference/`（自足的参考实现与确定性测试）；`checks/live-probe.ts`（真实服务探针）。

## 参考实现

入口是 [reference/search.ts](reference/search.ts) 中的 `deepseekSearch(input, deps)`。认证传输、超时和中止在 [reference/core/transport.ts](reference/core/transport.ts)。错误对象包含 `code`，HTTP 失败还包含 `status`；见 [reference/core/errors.ts](reference/core/errors.ts)。

参考实现不导入仓库内其他能力或目标细胞的代码。目标可以只移植这个能力，并内联、保留或重写它需要的传输代码。

## 验收契约

- 输入包含 query，可带 count、是否带回正文、原始问题和本地化 IP；query 长度以 Unicode code point 计算。query 和 count 的接口边界在发出任何网络请求前检查。query 会被修剪；原始问题与本地化 IP 为空时不发送，原始问题超过 query 预算时截断。
- 向官方 search 端点发出 JSON POST，带 Bearer 认证；请求体使用接口字段 `query`、`count`、`need_content`，并按需带 `ori_question` 和原样透传的 `localization`。
- 结果只保留可用字段；可选字段为空时省略。每条正文按单条预算截断，截断时带 `contentTruncated: true`。返回的 count 是请求条数，不保证等于 results.length。
- 空结果不是错误：返回 `results: []` 和一句如何修改 query 的提示。
- 输入边界错误分别为 `invalid_query`、`invalid_count`；缺少 key 为 `search_unavailable`，此时不发出请求。
- HTTP 失败为 `search_failed`，保留状态码和有限长度的提供方说明；超时为 `search_timeout`；调用方中止为 `search_aborted`。
- 调用方的中止信号会停止正在进行的请求；服务超时与回合中止可区分。

## 证据

[reference/search.test.ts](reference/search.test.ts) 是确定性证据：它注入 fetch，覆盖请求映射、结果映射、空结果、边界、错误、超时和中止。它还记录 `localization` 被原样发送、服务端拒绝非 IP 值时的错误映射。它证明代码在给定响应下的行为，不证明 DeepSeek 当前的服务、搜索结果质量或计费策略。

真实服务的证据需要运行 [checks/live-probe.ts](checks/live-probe.ts)。它需要密钥和网络，会发产生计费的调用，不在默认测试中。

## 目标验收门槛

- 目标自己的确定性测试必须覆盖参考测试的全部情形：请求映射（含 `need_content`、`ori_question`、`localization` 原样透传）、结果字段映射、空结果 note、条数/query 长度边界（含按 Unicode code point 计长）、截断标记、缺少 key 不发请求、提供方错误（字符串与对象两种 `error` 形态、状态码、不含密钥）、超时与调用方中止可区分；只测其中几条不算通过。
- 目标给模型的 schema 必须把 `localization` 的 IP 语义写清（见上「参数注意」）；工具描述与准则不得把 `localization` 说成地区码。
- 真实服务兼容需要运行 `live-probe.ts` 或等价探针；没有跑过，不能把确定性测试说成真实服务证据。

## 就绪条件

服务端运行环境要有可用的 DeepSeek API key、网络访问官方端点，以及全局 `fetch` / `AbortSignal`。参考实现还依赖 Node.js 的 TypeScript type stripping；目标如果换成自己的构建链，不需要保留这个运行方式。
