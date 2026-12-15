# machines

**描述：** 本机资源的声明式发现：扫描项目根下的 `machines/<name>/RESOURCE.md`，把每个声明的 `description` 按资源名排序，组成固定摘要块并注入模型上下文。模型判断需要某个资源时，再读取声明正文。它补的是“仅在这台运行机上成立、需要按需发现、不值得为其启动远程服务”的资源这一类对象。

**假设：** 目标细胞有一个会话上下文通道（系统提示或可见消息）和一个项目根目录；声明文件在 `<project>/machines/<name>/RESOURCE.md`，其中 `description` 是唯一的机器可读字段。`machines/` 只存在于项目级，没有全局层；目录是否纳入版本控制由目标自己决定。工具不规定上下文通道、块名、存储位置或读取工具。

## 参考实现

入口是 [reference/machines.ts](reference/machines.ts) 中的 `scanMachines(projectRoot)` 与 `renderLocalResources(resources)`，以及可单独测试的 `splitFrontmatter`、`parseDescription`、`compareNames`。

参考实现只做纯读扫描与渲染：输入一个项目根目录，输出确定性的摘要集合与固定文本；不做可用性探测、不缓存、不过滤、不写回。参考实现不依赖任何细胞、包或第三方依赖，只用 Node.js 的 TypeScript type stripping 与标准库。注入时机、上下文通道、更新块和界面标签是目标胶水，见 [NOTES.md](NOTES.md) 的移植映射表。

`description` 支持 plain、单引号、双引号、`|`、`>` 五种 YAML 标量写法，统一折叠为一行；嵌套映射、序列与多文档不在契约内。

## 验收契约

- **声明约定**：资源声明位于 `<project>/machines/<name>/RESOURCE.md`，`<name>` 由目录名推导；`description` 是唯一机器可读字段，正文无结构要求。缺少 `machines/`、子项不是目录、缺少声明文件、缺少 frontmatter、缺少 `description` 或 `description` 为空，一律静默跳过，不产生摘要、不是错误。
- **摘要块**：有资源时，摘要块固定为标题行 `## Local resources`、提示行 `Read machines/<name>/RESOURCE.md when a task depends on a resource; the list is only an index.`，以及每个资源一行 `- <name>: <description>`；无额外说明行、无空行、无末尾换行。没有可用声明时不产生摘要块，也不注入空块。
- **确定性**：资源按名字的 Unicode 码位升序排列，与宿主 locale 无关；二次扫描同一文件系统状态得到逐字节相同的结果。
- **纯读**：不探测声明指向的数据是否存在或可用，不缓存、不按可用性过滤、不写回任何文件；畸形或不可读的声明被跳过而不是报错。
- **注入**：会话开始时把摘要块注入模型上下文一次；注入通道由目标决定。`resume` 复用历史里的注入，不重复插入；工作目录不可用或没有可用声明时不注入；扫描失败只记警告，不影响会话创建。
- **更新**：声明变化（新增、删除或改写 `description`）后，不要求重载提示词或新建会话；下一次模型请求前比对摘要正文，变了才送出替换版本，相同内容不重复发送。替换版本被标记为同名块的新版本，旧版本不重写。

## 证据

[reference/machines.test.ts](reference/machines.test.ts) 是确定性证据，覆盖 frontmatter 的写法与畸形输入（plain/引号/块标量、重复键、CRLF/BOM、未闭合）、`machines/` 缺失、非目录项、缺声明、缺/空 `description`、码位排序、二次扫描一致且不写文件、声明指向的数据缺失时照常返回、摘要块逐字节渲染与空集合渲染为空串。

它证明扫描与渲染逻辑在给定文件系统状态下的行为；不证明目标细胞的上下文注入通道、模型会主动读取 `RESOURCE.md`、也不证明任何界面的展示。注入与更新的证据要在目标细胞里取：新建会话里出现 `## Local resources` 摘要块，改一个 `description` 后下一次请求出现替换块，删除全部声明后不再注入；模型是否自发消费依赖提示行，需要用一次非引导任务探针确认。

## 就绪条件

- 确定性证据：目标有可读的项目根目录与文件系统，不需要模型、网络或密钥。
- 注入证据：目标能启动一个会话并观察模型收到的上下文；不需要真实模型回合，但真实模型探针需要可用的模型密钥与网络。

## 不在这个工具里

声明正文的数据管理与再生成命令、可用性检查、忽略配置、全局资源目录、资源缓存或注册表；上下文通道的具体选择、块名与标签、界面上的展示行、`machines/` 的版本控制策略、读取声明正文所使用的工具——这些是各目标细胞自己的胶水；行为要求见 [NOTES.md](NOTES.md)。
