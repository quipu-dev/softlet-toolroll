# 界面接线参考

参考组件 `Files.tsx` 只依赖 `active`／`onQuery` 两个 props 与 [`../core/file-view.ts`](../core/file-view.ts)、[`clipboard.ts`](clipboard.ts)。目标可以替换组件名、样式与状态管理，但可观察面必须齐全（见 [检查清单](../../checks/CHECKLIST.md)）。

## 1. API 客户端

```ts
export async function attachFile(data: Blob, name?: string, mediaType?: string): Promise<UserFile> {
  const params = new URLSearchParams();
  if (name) params.set("name", name);
  if (mediaType) params.set("mediaType", mediaType);
  const body = await fetch(`/api/file${params.size ? `?${params}` : ""}`, { method: "POST", body: data }).then((r) => r.json());
  return body.file;
}

export async function getFiles(q?: string): Promise<FilesSnapshot> {
  return fetch(`/api/files${q ? `?q=${encodeURIComponent(q)}` : ""}`).then((r) => r.json());
}
```

发送时把待发的原始文件 map 成 `{ address, name, mediaType }` 放进 `/api/chat` 的 `files` 字段；`/api/steer` 不带 `files`。

## 2. composer：两条通道、逐条可切换

- **两个入口**：`图片` 与 `文件` 各对应一个隐藏的 `<input type="file" multiple>`：
  - 图片入口：`accept="image/*"`；
  - 文件入口：`accept="*/*"`（**必须**显式通用；不能用图片 accept，否则手机浏览器只给相册/相机选择器）。两个按钮各自触发自己的 input，点击区足够大。
- **默认分流**：`file.type.startsWith("image/")` → 视觉通道（走已有图片上传）；其余 → 原始文件通道（`POST /api/file`）。`mediaType` 传 `file.type`，空则由宿主回落 `application/octet-stream`。
- **逐条切换**：待发条目显示通道标签（视觉缩略图 / `原始文件 · 大小`）。图片条目保留原始 `File`（仅本页内存）时可切到原始文件；原始文件条目且 `mediaType` 以 `image/` 开头时可切回视觉通道（先用内存里的 `File`，刷新后用 `/api/raw?path=<提取路径>` 取回字节再传）。刷新后丢失原始 `File` 的图片条目隐藏切换按钮并说明原因。
- **忙时**：回合进行中**不**禁用「文件」入口——允许先加入待发；提交时若 `working && files.length > 0`，不发插话，提示「文件要等这一轮结束后再发送」并保留草稿/待发。图片插话照旧。
- **错误文案**：上传中显示「正在上传…」；失败显示具体错误；空文本但有待发文件允许发送。
- **拖拽/粘贴**：与选择器同样分流；不做静默丢弃。

## 3. 用户气泡上的文件卡片

`transcript` 归组把 upload 块挂到用户回合后（见 [宿主接线参考](../host/INTEGRATION.md) §7），`TurnView` 在用户气泡里渲染：

- 文字（若有）→ 图片缩略图（若有）→ 文件卡片列表；
- 每张卡片：`名字` + `大小`；`title` 带 `mediaType · path`；点击在新标签打开 `/api/raw?path=<提取路径>` 预览原文件（或等价的目标自有下载路由）；
- 只发文件的回合也渲染气泡（文字为空，只有卡片）。
- 卡片不进过程区：不要把 upload 块当过程行显示。

## 4. 「文件」tab

- 浮层/入口增加一个 tab（或目标自己的文件页），打开时才读目录；
- 搜索栏按文件名或 hash 过滤（输入即查，用请求序号丢弃旧响应；不需要防抖定时器）；
- 每行显示：文件名、字节大小、媒体类型、上传时间、完整地址、提取路径、对象是否可用（不可用标「对象已丢失」）；
- 动作：
  - **复制引用**：把 `fileReferenceText(file)` 写剪贴板（一个 upload 块条目的 JSON：`name/mediaType/bytes/address/path`），按钮就地显示「已复制 / 复制失败」（无自动消失定时器，指针离开或重查后复位）；
  - **下载**：`<a href={fileDownloadUrl(file)} download={file.name}>` 指向 `GET /api/file`；
- 顶部显示总数（`total` 大于返回行数时注明「显示前 N」）；空态区分「还没有上传文件」与「没有匹配的文件」；读取失败显示错误。

## 5. 样式参考（CSS 片段）

命名与变量按目标；下列规则只使用目标已有的设计变量（`--line`、`--muted`、`--fg`、`--accent`、`--ok`、`--warn`）并保持这些语义关系：

```css
.files { display: flex; flex-direction: column; min-height: 0; padding: 12px; }
.files-search input { width: 100%; padding: 6px 8px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: inherit; font: inherit; font-size: 13px; }
.files-list { flex: 1; min-height: 0; overflow-y: auto; list-style: none; margin: 0; padding: 0; }
.files-row { display: flex; gap: 8px; align-items: flex-start; justify-content: space-between; border-top: 1px solid var(--line); padding: 8px 2px; }
.files-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.files-name { color: var(--fg); font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.files-meta, .files-address, .files-path { color: var(--muted); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.files-address, .files-path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.files-actions { flex: none; display: flex; flex-direction: column; gap: 6px; }
.files-action { border: 1px solid var(--line); border-radius: 6px; background: transparent; color: var(--muted); font: inherit; font-size: 12px; padding: 3px 8px; cursor: pointer; text-align: center; text-decoration: none; }
.files-action[data-state="copied"] { color: var(--ok); border-color: var(--ok); }
.files-action[data-state="failed"] { color: var(--warn); border-color: var(--warn); }

/* 用户气泡里的文件卡片 */
.msg-files { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.msg-file { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; padding: 3px 8px; border: 1px solid var(--line); border-radius: 8px; color: var(--fg); font-size: 12px; text-decoration: none; }
.msg-file-name { max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.msg-file-meta { color: var(--muted); font-size: 11px; flex: none; }
```

移动端：`input[type=search]` 与 composer 文本框一样在窄屏用 16px，避免 iOS 聚焦自动放大。
