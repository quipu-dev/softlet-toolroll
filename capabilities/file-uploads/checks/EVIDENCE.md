# 证据

证据分三层：确定性测试（参考实现的逻辑）→ 运行中细胞的 HTTP 探针（宿主接线）→ 目标可观察面核对清单（界面入口与持久性）；真实模型演示只作为更高一档的补充证据，不替代前面的门槛。

## 1. 确定性测试（不需要模型、网络或密钥）

```sh
node --test \
  capabilities/file-uploads/reference/core/files.test.ts \
  capabilities/file-uploads/reference/core/file-view.test.ts \
  capabilities/file-uploads/reference/host/routes.test.ts
```

覆盖情形：

- **`core/files.test.ts`**
  - 字节按 sha256 寻址、按前两位分片、对象与提取副本逐字节一致、原名（含空格、Unicode）保留；
  - 同字节多名字共享一个对象（各自提取路径），目录各留一行；
  - 超限上传中止并清理临时文件；空文件可准入；
  - 删掉提取副本后 `resolve({address})` 从目录恢复名字/媒体类型并重建副本；未知地址返回 undefined；
  - 目录 upsert（同地址同名更新声明）、按名与按 hash 搜索（不区分大小写、`%/_/\` 字面量）、`total`、`available=false`（对象丢失）；
  - 空库回填：从提取目录与会话日志 upload 块恢复名字/媒体类型/时间/字节；
  - 原名安全化：只替换路径分隔符/控制字符、`.`/`..`/空名兜底、超长截断保扩展名；
  - 块渲染的 JSON 字段、标签边界（名字里的换行/引号不会伪造闭标签）、确定性；`parseUploadBlock` 往返与坏输入；`fileRefsOf` 拒绝非法引用。
- **`core/file-view.test.ts`**：大小格式、复制引用 JSON 字段与顺序、下载 URL 编码。
- **`host/routes.test.ts`**：上传回复形状与 413 映射、列表按名/hash 搜索与非法 limit 400、下载附件头（含非 ASCII 文件名）与仅凭地址下载、未知地址 404。

证据边界：只证明参考逻辑在给定输入与临时目录下的行为；不证明目标的路由接线、会话投影、界面或热替换。

## 2. HTTP 探针（对运行中的目标）

```sh
FILE_UPLOADS_PROBE_URL=http://127.0.0.1:<port> node capabilities/file-uploads/checks/live-probe.ts
FILE_UPLOADS_PROBE_URL=http://127.0.0.1:<port> node capabilities/file-uploads/checks/live-probe.ts --cell-root <目标 cell 目录>
FILE_UPLOADS_PROBE_URL=http://127.0.0.1:<port> node capabilities/file-uploads/checks/live-probe.ts --chat
```

核心阶段（默认，无需模型）断言：上传返回地址 = 原字节 sha256、原名与媒体类型保留、字节数正确、提取路径合规；`/api/files` 按名字和 hash 都能搜到该行且元数据正确；`/api/file` 按地址+名字下载得到附件头与精确字节；仅凭地址也能下载；未知地址 404、坏 limit 400、chat 的非法 `files` 400。`--cell-root` 额外断言删掉提取副本后仍能凭地址下载且副本在原路径重建。`--chat` 需要目标有可用模型（会产生 token 费用），断言一轮真实请求的事件流里出现 `block: "upload"` 的上下文事件与该地址。

探针会在目标目录留下一条 probe 上传（`data/files`、`data/uploads` 与 `index.sqlite` 各一行），按目标规则自行清理。它不替代确定性测试。

## 3. 目标可观察面检查清单

按 [`CHECKLIST.md`](CHECKLIST.md) 在目标自己的入口逐项核对。每项标 `通过` / `失败` / `不适用`（不适用写原因），保留目标自己的证据：界面截图/录屏、HTTP 响应片段、会话记录片段、重启前后的文件片段。证据取在目标公开面，不把真实密钥、完整会话或带主机名的绝对路径贴进仓库。

## 4. 可选的真实模型演示

上传一段音频（原始文件通道）→ 模型用工具（如 ffmpeg/python）生成梅尔频谱 PNG → 用 `read` 之类工具把图送进视觉通道 → 模型描述频谱内容。它证明“模型真的能基于原始数据推理”，属于演示/探针级证据；需要真实模型与目标机的解码工具，不作为移植验收的最低门槛，但建议保留一次会话记录作为产品级证据。
