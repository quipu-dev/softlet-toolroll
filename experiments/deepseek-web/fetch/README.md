# deepseek_fetch

**描述：** 通过 DeepSeek 官方 `/v1/tools/fetch` 把一个 HTTP/HTTPS URL 抓成标题和 Markdown 正文。页面提取由 DeepSeek 完成；这个工具不解析 HTML，也不承担浏览器渲染。

**假设：** 宿主在服务端提供 DeepSeek API key；工具不读取配置、环境变量或模型 profile。API key 只用于认证请求，不进入结果或错误消息。

## 参考实现

入口是 [fetch.ts](fetch.ts) 中的 `deepseekFetch(input, deps)`。认证传输、超时和中止在 [core/transport.ts](../core/transport.ts)。错误对象包含 `code`，HTTP 失败还包含 `status`；见 [core/errors.ts](../core/errors.ts)。

## 验收契约

- 只接受带 host 的 HTTP/HTTPS URL；拒绝空输入、其他协议和携带用户名或密码的 URL。URL 长度边界在发出任何网络请求前检查。
- 向官方 fetch 端点发出 JSON POST，带 Bearer 认证，请求体为 `{ url }`。返回的 `url` 是修剪后的传入地址，不是响应跳转后的最终地址。
- 标题和正文缺失时返回空字符串；正文按页面预算截断，截断时带 `contentTruncated: true`。没有正文的页面不是工具错误，除非服务端把它报告为失败。
- URL 错误为 `url_required` 或 `invalid_url`；缺少 key 为 `fetch_unavailable`，此时不发出请求。
- HTTP 失败为 `fetch_failed`，保留状态码和有限长度的提供方说明；超时为 `fetch_timeout`；调用方中止为 `fetch_aborted`。超时和外部中止可区分。
- 调用方的中止信号会停止正在进行的请求。

## 证据

[fetch.test.ts](fetch.test.ts) 是确定性证据：它注入 fetch，覆盖请求映射、页面映射、截断、错误、URL 边界、超时和中止。它证明代码在给定响应下的行为，不证明 DeepSeek 当前的服务、页面质量或计费策略。

一次真实抓取如果页面没有超过正文预算，不会触发 `contentTruncated`；这只证明正常页面的返回，截断分支仍需要预算被超过的证据。

真实服务的证据需要运行 [live-probe.ts](../live-probe.ts)。它需要密钥和网络，会发产生计费的调用，不在默认测试中。

## 就绪条件

服务端运行环境要有可用的 DeepSeek API key、网络访问官方端点，以及全局 `fetch` / `AbortSignal`。参考实现还依赖 Node.js 的 TypeScript type stripping；目标如果换成自己的构建链，不需要保留这个运行方式。
