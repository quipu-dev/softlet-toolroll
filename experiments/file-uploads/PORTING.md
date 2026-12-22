# 移植顺序与接线

按依赖顺序做，每一步之后目标仍可运行、可回退。名字是参考，目标可改。

## 0. 就绪检查

- Node 支持 `node:sqlite`（`import { DatabaseSync } from "node:sqlite"`）。
- 目标有 `data/` 或等价可写目录，已进 `.gitignore`，且 `cell:new`/复制规则会排除它。
- 目标有上下文块投影（独立命名记录 → 独立 user 消息）、会话日志追加 API、聊天回合 + 插话、`/api/contract` 类事实端点（可选）。
- 目标已有或决定不做视觉通道（见 `CONTRACT.md` §9）。

## 1. 记录层与存储（先落地，不影响现有行为）

1. 拷贝 `reference/core/files.ts` 到目标宿主（如 `packages/cell-host/src/files.ts`）——只依赖 `node:*`。导出 `createFileStore`、`renderUploadBlock`、`parseUploadBlock`、`fileRefsOf`、`safeFileName`、`MAX_FILE_BYTES`、`MAX_FILE_ROWS` 等。
2. 在宿主创建 `createFileStore({ cellRoot, dataDir })`；每代一个实例即可（SQLite 自带锁；不要把新方法加在跨代共享的旧 store 对象上）。
3. 目标若已有存量上传（`data/uploads/*/*/*` 或会话里的 upload 块），无需写迁移脚本：空库首次打开时自动回填，跑一次即完成。

## 2. 宿主路由与契约

4. 接入 `reference/host/routes.ts` 的三个处理函数（或按 `CONTRACT.md` §6 自己实现）：
   - `POST /api/file`（流式）；
   - `GET /api/file`（下载原字节 + 附件头）；
   - `GET /api/files`（搜索目录）。
5. 接口契约（若有）加三端点、`files` 字段与 `limits.fileBytes`；不铸新格式号。

## 3. 模型上下文（不动词表）

6. 聊天入口（`POST /api/chat`）接受 `files`（`fileRefsOf` 校验 → `store.resolve` → `renderUploadBlock` → 传给 runner；`text` 可空）；失败码 `bad_file_ref` / `unknown_file`。
7. 插话入口（`POST /api/steer`）带 `files` → 400 `files_not_supported`。
8. runner：在装载块之后、投影历史之前追加 `message/context { block: "upload", mode: "load", text, turnId }`；向页面推一条 `context` 事件（`block: "upload"`, `label/title: "上传文件"`, `mode: "load"`）。见 `reference/host/INTEGRATION.md` §5。
9. 系统提示词阅读规则：加 `upload` 一行并把「同名块只有最后一份有效」限定到状态块（`reference/host/INTEGRATION.md` §6）。老会话不处理。
10. 历史投影：`turn/user` 空文本也保留 user 项；`upload` 上下文项带标签「上传文件」与固定标题。转录归组把 upload 项挂到紧随的用户消息、不进过程区（见 `reference/host/INTEGRATION.md` §7）。

## 4. 界面

11. composer 两条通道与逐条切换、忙时规则、`File.type → mediaType`、错误/上传中文案：见 `reference/ui/INTEGRATION.md` §2。
12. 用户气泡文件卡片：见 `reference/ui/INTEGRATION.md` §3。
13. 「文件」页：可直接用 `reference/ui/Files.tsx`（只需 `active` 与 `onQuery`），或按 `reference/ui/INTEGRATION.md` §4 自己实现等价入口；样式参考 §5。
14. 若目标是标准浮层：新增「文件」tab，记住 tab 的持久化白名单里加上它。

## 5. 验证

15. 移植 `reference/core/files.test.ts` 与 `reference/host/routes.test.ts`（或等价覆盖全部情形），跑目标自己的测试命令。
16. 跑 `live-probe.ts` 对运行中的目标：`FILE_UPLOADS_PROBE_URL=http://127.0.0.1:<port> node file-uploads/live-probe.ts --cell-root <目标 cell 目录>`；有可用模型时再加 `--chat`。
17. 按 `CHECKLIST.md` 在目标入口逐项核对并留证据。

## 必须保持 vs 可替换

- **必须保持**：`CONTRACT.md` 的全部可观察行为（内容寻址/不可变/分片/原子写/上限、原名规则与提取路径确定性、SQLite 目录行与恢复/回填/搜索、块 JSON 字段与「独立 user 消息在原文之前、不改词表」、steer 拒文件、只发文件仍是回合、两通道与默认分流、文件页的搜索/复制/下载/元数据、错误码与附件响应头、契约发布、前缀稳定与热替换安全）。
- **可替换**：端点路径与错误码字面（保持一致即可）、块名（宿主/提示词/界面三处一致）、目录表名与位置、路径前缀、React 组件与样式、状态管理、测试框架、是否把 `file-view.ts` 放进前端包或别处、是否保留「图片通道」。
