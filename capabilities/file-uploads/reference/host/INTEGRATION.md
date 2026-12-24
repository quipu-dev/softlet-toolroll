# 宿主接线参考（不规定路由框架）

下面按依赖顺序写需要接到目标细胞里的位置。名字（路由、块名、函数、组件）由目标决定；必须保持不变的是 [README](../../README.md) 验收契约里列出的可观察行为。

## 1. 存储实例

每个宿主生成（或应用的生命周期）创建一个 `FileStore`：

```ts
import { createFileStore } from "./files.ts";

const files = createFileStore({ cellRoot, dataDir }); // dataDir 通常是 <cell>/data
```

- 只依赖 `node:*`（含 `node:sqlite`）。目标 Node 需支持 `node:sqlite`（≥22.5；本能力的参考证据在 26 上跑）。
- 写入是原子的、幂等的；目录（`index.sqlite`）与对象区都在 `data/` 下，随 `data/` 一起被忽略与排除。
- 热替换时每个生成各开一个连接即可：SQLite 的 `busy_timeout` 兜住同进程多连接的短暂并发；不要把 store 塞进需要兼容旧实例的跨代共享槽（除非你保证旧实例没有新方法调用）。

## 2. 三个 HTTP 端点

`routes.ts` 给出与框架无关的 `uploadReply` / `listReply` / `downloadReply`。接进路由时：

| 路由 | 输入 | 回复 |
|---|---|---|
| `POST /api/file?name=&mediaType=` | 原始请求体（流） | `200 { file: { address, name, mediaType, bytes, path } }`；超限 `413 file_too_large`；其它 `400` |
| `GET /api/files?q=&limit=` | 查询参数 | `200 { files: [...], total }`；坏 `limit` `400 invalid_limit` |
| `GET /api/file?address=&name=` | 查询参数 | 200 原字节流（`content-type: mediaType`，`content-disposition: attachment; filename*=UTF-8''…`）；不存在 `404 not_found` |

要点：

- 上传必须把**请求流**交给 `store.upload`（不要先把整个文件读进内存）；`/api/file` 的 `GET` 与 `POST` 同路径不同方法。
- 下载返回的一定是**对象区原字节**，不是提取副本；`resolve` 会在提取副本缺失时按目录补回。
- 不要把 `/api/file` 的 GET 与 `/api/files` 混成同一路径；也不要把图片上传 `POST /api/attach` 改成通用上传。

## 3. chat 接受 `files`

聊天请求体新增可选的 `files: [{ address, name?, mediaType? }]`，与 `images` 并列、互不混用：

```ts
const refs = fileRefsOf(body.files);            // undefined = 非法形状 → 400 bad_file_ref
if (refs === undefined) throw badRequest("bad_file_ref");
if (text === "" && images.length === 0 && refs.length === 0) throw badRequest("text_required");
const uploads = refs.map((ref) => {
  const file = files.resolve(ref);              // 校验对象存在、恢复缺失提取副本
  if (file === undefined) throw badRequest("unknown_file");
  return file;
});
const uploadBlock = uploads.length === 0 ? undefined : renderUploadBlock(uploads);
```

- 地址校验失败/对象不存在 → `400`，不开启回合。
- `uploadBlock` 传给 runner（见下）；`text` 可以为空（只发文件是合法回合）。
- `images`、图片附件存储、视觉装配逻辑保持原样。

## 4. steer 拒绝 `files`，并保留插话边界

插话不参与文件块的请求边界重排，直接拒绝：

```ts
if (body.files !== undefined && (!Array.isArray(body.files) || body.files.length > 0)) {
  throw badRequest("files_not_supported");
}
```

客户端在回合进行中仍可先把文件加入待发，但不能作为插话发送（见 `ui/INTEGRATION.md`）。

## 5. runner 写入 `<softlet:upload>` 块

在「装载上下文块之后、投影历史之前」写一条上下文记录——这样本轮投影就带着它，而且它是**独立 user 消息**、位于用户原文之前：

```ts
const installed = ensureBlocks(session, blockInput);
const uploadBlock = options.uploadBlock;
if (uploadBlock !== undefined && uploadBlock !== "") {
  session.append("message/context", { block: "upload", text: uploadBlock, mode: "load", turnId });
}
const history = projectConversation(session.records(), options);

// 在已装载块之后，向页面推一条 context 事件（实时与历史同形）：
if (uploadBlock !== undefined && uploadBlock !== "") {
  emit({ type: "context", block: "upload", label: "上传文件", title: "上传文件", mode: "load", text: uploadBlock });
}
```

- 不改会话词表：复用 `message/context` 记录；不改已有字段含义；不需要新格式 id。
- 块文本由 `renderUploadBlock` 渲染：`<softlet:upload>\n[JSON 数组]\n</softlet:upload>`，字段顺序固定、`JSON.stringify(..., null, 2)` 确定性。
- 逐字节稳定：同一上传重建出的文本一致，只追加不改写，前缀缓存稳定。

## 6. 系统提示词阅读规则

在上下文块的阅读规则里加一行，并把「同名块只有最后一份有效」限定到状态块（老会话不管）：

```
- upload：用户紧接在它后面的那条用户消息上传的原始文件（未做规范化）；块内是 JSON 数组，每项含 name（原始文件名）、mediaType、bytes、address、path（cell 内相对路径，用工具读取）。每个 upload 块只属于它旁边的用户消息，多次上传各自保留。
……
状态块（cell_identity、project_instructions、tool_catalog）出现多次时只有最后一份有效；用户当前这句话高于任何块。
```

## 7. 历史投影与转录

- **历史**：`turn/user` 即使文本为空也要投影成一条 user 项——只发文件的回合靠它仍是独立回合（`{ kind: "user", text, time }`，`images` 省略）。`message/context` 照常投影成 `{ kind: "context", block, label, title?, mode, text }`，给 `upload` 加标签「上传文件」与固定 `title: "上传文件"`。
- **转录归组**：把 `block === "upload"` 的上下文项从过程区拿掉，作为「待归属上传」暂存，挂到**紧随其后的用户消息**上（`Turn.userFiles`，用 `parseUploadBlock(item.text)` 读出文件列表）；绝不能落进上一条用户消息的回合。
- **只发文件**：用户项文本为空但有 `userFiles` 时仍渲染用户气泡。
- **气泡卡片**：见 [界面接线参考](../ui/INTEGRATION.md)。

## 8. 契约与文档

- 接口契约（如果有 `/api/contract` 一类事实发布）加入上表三个端点、chat 的 `files` 字段与 `limits.fileBytes`；不铸新契约格式号（增字段/增端点按项目惯例）。
- 目标的能力目录（`catalog/` 或等价物）与实现同一次提交更新；写一条决策记录说明两条通道、目录与恢复、块协议。
