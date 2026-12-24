# computer-use

**描述：** 通过 `cua-driver` CLI 观察并操作本机图形桌面。一个代理工具接收 `{tool, args}`：`list` 列出驱动当前提供的工具，`describe` 取某个工具的完整说明与参数 schema，其余名字原样代理给驱动（窗口与桌面状态、截图、点击、输入、热键、滚动、拖拽、`run_steps` 批处理等）。截图不进入文本结果：工具把驱动写出的 PNG 交给嵌入方提供的附件接收面，返回图片引用加文本结果。

**假设：** 目标有可用的 `cua-driver` 可执行文件与图形会话；有一个能注册带对象参数的工具的位置，以及一个回合级中止信号。若目标要把截图交给模型，还需要一个不可变图片接收面（参考实现只要求一个 `admit({data, name}) => Promise<unknown>` 的注入回调）。能力切片不规定附件存储的形状、模型工具名、模型可见描述、scratch 目录位置或错误文案；参考实现只给出一组具体默认值。驱动自带的工具名、参数、坐标语义、权限和会话语义随驱动版本变化，全部由驱动决定，不在能力切片里镜像。

## 参考实现

入口是 [reference/computer.ts](reference/computer.ts) 的 `createComputer(options)`，返回 `{ run(request, signal?) }`；`resolveBinary()` 解析可执行文件位置。参考实现不依赖任何细胞、包或第三方依赖，只用 Node.js 的 TypeScript type stripping 与标准库。

`options` 只有五个字段：`root`（scratch 位于 `<root>/.softlet/computer/`）、可选的 `attachments`（图片接收面）、可选的 `bin`（驱动可执行文件，缺省走 `resolveBinary`）、可选的 `daemonWaitMs` 与 `callTimeoutMs`（默认值与测试缝隙）。参考实现通过子进程运行驱动 CLI，不内嵌 MCP 客户端。

目标胶水（工具注册与 schema、模型 prompt 与准则、附件存储与规范化、会话日志与 planner 接线、策略与错误展示）不在参考实现里，但其中用户/模型可观察的行为是下方验收契约的必需项；具体命名与形状由目标决定，见 [NOTES.md](reference/NOTES.md) 的移植映射表。

## 验收契约

- **代理与发现**：`tool` 是字符串，先修剪两端空白；空或缺失返回 `tool_required`。`tool: "list"` 运行驱动 `list-tools`，把每个非空输出行按第一个冒号拆成 `{name, description}`，没有冒号的行只有 `name`；返回 `{tools: [...]}`。`tool: "describe"` 要求 `args.name` 是非空、修剪后符合 `^[A-Za-z][A-Za-z0-9_-]*$` 的工具名，缺失或非字符串返回 `args.name_required`，不合形状返回 `invalid_tool: <name>`；它运行 `describe <name>` 并返回修剪后的 stdout 文本。其他工具名必须符合同一形状，否则在调用驱动前返回 `invalid_tool: <tool>`。`args` 省略时按 `{}`；提供时必须是普通对象（`null`、数组、标量都返回 `args_must_be_object`）。除了截图的特殊字段外，`args` 原样透传给驱动。
- **调用与文本结果**：代理调用以 `call --screenshot-out-file <scratch> <tool> <json args>` 的形式运行驱动。调用方传入的 `screenshot_out_file` 一律被删除，路径由工具接管。驱动的 stdout 修剪后为空得到 `{}`；能解析为 JSON 就用解析值；否则整段修剪后的文本作为字符串结果。顶层是对象时删掉 `screenshot_png_b64`，保证截图字节不会夹在文本结果里。结果的序列化长度（字符串按自身，对象按 `JSON.stringify`）超过 200000 字符时，改为 `{truncated: true, output: <前 200000 字符>, note: <缩小返回量的提示>}`。
- **截图接管**：成功调用后，如果 scratch 路径存在且是非空普通文件，工具读取字节并以 `<tool>.png` 交给附件接收面；接收面返回的引用原样放在结果里，整体形状是 `{kind: "image", attachment, result}`，其中 `result` 是上面得到的文本结果。没有产生截图时只返回文本结果。产生了截图但目标没有配置接收面时返回 `image_store_unavailable`，不把字节塞回文本。scratch 文件在成功、驱动失败、超时、中止、缺接收面以及守护进程自动拉起失败等所有路径上都会被删除（整个代理调用与守护进程重试必须包在同一个 `finally` 清理范围内）。
- **守护进程**：只有代理调用会在驱动报告守护进程未运行时自动拉起：第一次调用以非零退出且 stderr 或 stdout 含 `daemon is not running`（不区分大小写）时，后台启动一次 `cua-driver serve`（detached，不继承标准流），按间隔轮询 `status`，直到输出匹配 `daemon is running`（默认等待 5 秒），然后把原调用重试一次。同一进程内对同一可执行文件的并发启动共享同一个等待；等待期内没起来返回 `cua_driver_unavailable`，不继续重试。`list` 与 `describe` 不触发自动启动。
- **超时与中止**：单次驱动调用默认 120 秒超时（`status` 探测 3 秒）。超时杀死子进程并报告 `cua_timeout`（发现命令）或 `cua_timeout: <tool> (<秒>s)`（代理调用）。调用方的 `AbortSignal` 触发时杀死子进程并报告 `aborted`；超时与调用方中止可区分。已经发出的桌面动作不会因为超时或中止被撤销。
- **错误**：驱动非零退出报告 `cua_error: <stderr 或 stdout 的最多 2000 字符，去空白；都为空则是 exit <code>>`。可执行文件不存在（`ENOENT`）报告 `cua_driver_not_found: ...`；其他启动失败报告 `cua_driver_spawn_failed: <原因>`；接收面自身抛错原样传播。
- **可执行文件解析**：显式 `bin` 优先；否则用非空的 `CUA_DRIVER_BIN`；否则在 `PATH` 各目录、用户主目录下的 `.local/bin` 与 `.cua-driver/bin` 中查找驱动名（Windows 依次尝试 `.exe`、`.cmd`、无后缀），找不到时以 `cua-driver` 交给系统查找，最终由 `cua_driver_not_found` 报告缺失。驱动不随目标复制。
- **只做代理**：工具不自己抓屏、不实现输入、不解析驱动的工具 schema、不管理驱动的权限、会话或更新；这些语义由 `cua-driver` 决定。驱动新增、改名或删除工具不需要改工具代码。

## 证据

[reference/computer.test.ts](reference/computer.test.ts) 是确定性证据。它写一个带 shebang 的假可执行文件当驱动，用真实子进程协议覆盖：`list` 与 `describe` 的解析与校验、参数透传与截图字段接管、截图经接收面入库且字节不进入结果、缺少接收面拒绝截图、失败后 scratch 清理、守护进程自动启动并重试一次、并发调用共享一次启动、第二次调用不重启、守护进程起不来报错、输入与驱动错误、缺失与不可执行二进制、`CUA_DRIVER_BIN`、非 JSON/空输出与超长截断、超时、调用方中止。

它证明代理逻辑对给定 CLI 输出的行为，不证明：真实 `cua-driver` 当前版本接受这些命令行与输出格式；真实截图字节能被目标的附件存储规范化；真实桌面的抓屏、权限、坐标、窗口树或任何点击/输入动作正确；模型会选择正确的工具与参数。假驱动也不会替代目标集成测试。

真实调用证据是单独的只读探针 [live-probe.ts](checks/live-probe.ts)：用参考实现与内存接收面，列出真实驱动的工具、取 `get_desktop_state` 的 schema、以 `max_image_dimension: 256` 抓一次桌面，检查得到图片结果、字节进入接收面、结果无内嵌 base64、scratch 清空。它需要本机有可用的 `cua-driver` 和图形会话，不属于默认测试；它不点击、不输入、不聚焦、不启动或关闭任何窗口，也不把截图写到接收面之外。它只验证一条只读调用链，不验证输入类工具、拖拽、批处理或权限被拒时的行为；这些按 [CHECKLIST.md](checks/CHECKLIST.md) 在目标里逐项观察，并留下演示、录屏或会话记录作为证据。

## 目标验收门槛

- **确定性证据**：目标自己的测试必须覆盖上方验收契约的全部条目，至少等价于参考测试列出的情形：`list`/`describe` 解析与校验、参数透传与 `screenshot_out_file` 接管、截图经接收面入库且字节不进入结果、缺少接收面拒绝截图、失败/超时/中止/守护进程拉起失败后的 scratch 清理、守护进程自动启动并重试一次、并发调用共享一次启动、第二次调用不重启、守护进程起不来报错、缺失与不可执行二进制、`CUA_DRIVER_BIN`、非 JSON/空输出与超长截断、超时、调用方中止。只挑几条基本用例不算通过；目标应保留可缩短超时/等待预算的测试缝隙，否则超时与守护进程失败路径无法证明。
- **只读真实探针**：目标要声称“兼容真实 cua-driver”时，必须移植或运行等价于 [live-probe.ts](checks/live-probe.ts) 的探针（列出真实工具、取 schema、抓一次小尺寸桌面、确认字节进入附件存储、结果无内嵌 base64、scratch 清空）。没有跑过探针，就不能把确定性测试说成真实驱动兼容。
- **操作类真实证据**：目标要声称“能操作真实桌面”时，必须按 [CHECKLIST.md](checks/CHECKLIST.md) 在目标里逐项确认并留下检查表记录与演示/录屏/会话记录，达到最低通过门槛；确定性测试与只读探针都不能代替。
- **模型可见面**：模型工具的 `description` 与准则必须实际传给模型，包含先 `list`/`describe` 再调用、先观察再行动、坐标/token 来自最近状态、变化后重新取状态、多步 `run_steps`、`session` 复用、文件读写仍走文件工具、先看 `get_guide`；工具标记为高副作用。工具 schema 不能让校验层把非对象 `args` 静默当成 `{}`，非法 `args` 必须返回明确错误。

## 就绪条件

- 确定性证据：Node.js 支持 TypeScript type stripping，系统能执行带 shebang 的脚本并设置可执行位（参考测试用临时目录里的假驱动）；不需要模型、网络、密钥或真实桌面。
- 只读真实探针：本机可解析到 `cua-driver`，存在图形会话且驱动能抓屏；不需要模型密钥或网络。
- 操作类真实证据：驱动有输入权限，目标能观察动作后的桌面状态；按 [CHECKLIST.md](checks/CHECKLIST.md) 逐项核对，证据是演示、录屏或检查表记录，不是默认测试。

## 不在这个能力里

具体工具描述措辞与命名、副作用等级的具体取值、附件存储与图片规范化格式、`{kind:"image"}` 在 planner 与上下文里的读取实现、scratch 目录的权限与保留策略、超时与截断预算是否可配置、错误码到用户文案的映射措辞、驱动的安装/更新/权限/配置与守护进程的跨进程管理——这些实现方式由各目标细胞决定；但工具注册与 schema 形状、模型可见准则、高副作用标记、附件接收面、scratch 清理、错误码面和可执行文件解析是上方验收契约与「目标验收门槛」的必需项，不能以“属于胶水”省掉；行为要求见 [NOTES.md](reference/NOTES.md)。
