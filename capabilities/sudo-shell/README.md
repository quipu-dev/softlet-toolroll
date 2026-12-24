# sudo-shell

**描述：** 用户在前端输入 sudo 密码，宿主验证后打开一个只存在内存里的解锁窗口；窗口期内，agent 的 `sudo_shell` 工具（独立于普通 `shell` 的工具名）能以 root 运行命令，密码由宿主经子进程 stdin 注入。不修改 sudoers，不安装 systemd 服务，不依赖桌面 polkit 弹框。密码不落盘、不进 argv 或环境、不进日志、会话记录和工具结果。

**假设：** 目标有一个可输入密码的用户界面（推荐放在全局设置面而不是页面正文，因为解锁窗口是宿主级的）、宿主有保存内存状态与 spawn 子进程的能力（有普通 shell 工具与前景/后台任务管线更好），以及一个能被策略单独禁用的工具注册面。目标决定 HTTP 路由形状、工具名、界面组件与配置；参考实现只给解锁窗口与特权命令的 spawn 规格。

## 参考实现

入口是 [reference/privilege.ts](reference/privilege.ts) 的 `createPrivilege(options)`，返回 `{ status, unlock, lock, spec }`；`defaultExec` 是只用管道的默认执行器。参考实现不依赖任何细胞、包或第三方依赖，只用 Node.js 的 TypeScript type stripping 与标准库。

`options` 是注入缝隙：`exec`（测试替身）、`now`（窗口时钟）、`ttlMs`（默认 `UNLOCK_TTL_MS`）、`sudo`（可执行文件名，默认 `sudo`）。解锁窗口与 spawn 规格是机制本体；输入框、路由、工具注册、任务管线、策略与展示都由目标按自己的结构接上，见 [NOTES.md](reference/NOTES.md) 的移植映射表。

## 验收契约

- **可用性与状态**：`status()` 不触发密码提示，返回 `{ available, unlocked, until? }`。`available` 用 `sudo -V` 判断并缓存在实例内；sudo 不存在或不可执行时 `available: false`，其余字段为 `unlocked: false`，不抛错。`unlocked` 只在可用且窗口未过期时为真，并带 `until`（毫秒时间戳）。
- **解锁校验**：`unlock(password)` 对空字符串返回 `password_required`（不计入失败次数）；对错误密码、非零退出、超时或执行错误一律 fail closed 返回 `invalid_password`；成功时窗口从当前时间起持续 `ttlMs`，并清零失败历史。
- **验证不留 OS 时间戳**：校验命令固定为 `sudo -k -S -p '' -v`，密码以 `<password>\n` 写在子进程 stdin 上；成功后立即执行 `sudo -k`。因此解锁窗口期内，同一台机器上其它终端或同用户进程的 `sudo -n true` 仍然失败——唯一的入口是宿主进程内存里的窗口。
- **限流**：失败校验按滑动窗口计数（`ATTEMPT_WINDOW_MS` 内最多 `MAX_UNLOCK_ATTEMPTS` 次）；达到上限后 `unlock` 返回 `too_many_attempts` 且不调用 sudo；窗口滑过之后可再次尝试；成功解锁清零计数。
- **密码生命周期**：密码只保存在进程内存里，`lock()` 或到期立即清空并执行 `sudo -k`；到期由定时器（unref）与每次 `status`/`unlock`/`spec` 调用时的惰性检查共同保证。`status`、`unlock` 的返回值与错误信息不含密码；密码不写入任何文件。唯一携带密码的形状是 `spec.stdin`，它只作为子进程 stdin 写入后关闭。
- **特权执行规格**：`spec(command)` 在未解锁时抛 `privilege_locked`，sudo 不可用时抛 `sudo_unavailable`；成功时返回 `{ file: "sudo", args: ["-S", "-p", "", "--", "/bin/bash", "-c", command], stdin: "<password>\n" }`。`command` 作为单个参数交给 `bash -c`，参考实现不做插值、不拼 shell 字符串。调用方只能用它在已有任务/输出管线里 spawn，不能把 `stdin` 写进命令、日志或结果。
- **目标工具面（必需）**：目标把特权执行暴露为独立工具名（例如 `sudo_shell`），与普通 `shell` 分开，使策略可以单独禁用；未解锁时工具调用失败并给出可读的 `privilege_locked` 指示（提示用户解锁后重试），不能静默以普通用户执行；解锁后命令以 root 运行，输出、超时、前台/后台与截断走目标已有管线；工具描述与准则告诉模型密码由宿主注入、不要在命令里写 sudo 或索要密码。
- **目标界面（必需）**：密码输入框在全局设置界面（不是页面正文/`.stage`），`type=password`，提交后立即清空输入框；界面显示可用性、未解锁/已解锁与剩余时间、锁定动作，以及可读的错误反馈（密码错、限流、sudo 不可用）；解锁状态刷新后一致，多页面共享同一宿主窗口。
- **宿主级共享**：解锁窗口属于宿主进程，不属于某个会话或页面；窗口内任意会话的工具调用都可用，任一页面解锁/锁定即时反映到状态接口。
- **热替换与进程边界（目标若支持热替换）**：热替换后解锁窗口保留在共享状态上（不因换代码丢失）；共享实例缺少新方法时重建而不是在调用时报错；如果执行特权命令的任务执行器来自旧代代码（不认 spawn 规格），必须拒绝执行并提示重启进程，绝不能静默退回普通用户运行。

## 证据

[reference/privilege.test.ts](reference/privilege.test.ts) 是确定性证据，用假 sudo 执行器覆盖：初始可用/未解锁、sudo 缺失、空密码与错误密码不保留、校验超时 fail closed、解锁后的 spawn 规格与密码只走 stdin（不进 argv、结果与状态）、解锁后立即 `sudo -k` 清时间戳、窗口到期清空并 revoke、手动锁定、失败限流与窗口滑过后恢复、成功重置失败计数、到期后 `spec` 拒绝。

它不证明：真实 sudo 接受这个密码、目标细胞的界面与工具接线、跨会话共享、热替换与进程边界行为、真实 root 命令的效果。真实机器上的证据按 [CHECKLIST.md](checks/CHECKLIST.md) 在目标里逐项观察并留下记录（会话记录、工具结果、界面截图或检查表）；无法用确定性测试代替。

运行确定性测试：

```sh
node --test capabilities/sudo-shell/reference/privilege.test.ts
```

## 目标验收门槛

- **确定性证据**：目标自己的测试必须覆盖参考测试的全部情形（可用性、空/错密码、校验错误 fail closed、spawn 规格与密码只走 stdin、解锁后清时间戳、到期 revoke、手动锁定、限流与恢复、成功重置计数、锁定时 spec 拒绝）。只测“正确密码能解锁”不算通过。
- **真实 sudo 证据**：目标必须按 [CHECKLIST.md](checks/CHECKLIST.md) 在一台当前用户在 sudo 组、`sudo` 会提示密码的机器上核对：界面输入密码解锁、`sudo_shell` 运行 `id -u` 得到 `0`、同机其它 shell 的 `sudo -n true` 在窗口期内仍失败、锁定与到期后工具回到 `privilege_locked`、日志/会话/工具结果中没有密码。只跑确定性测试不能声称真实 sudo 链路可用。
- **界面与共享面证据**：设置里的密码输入、提交后清空、剩余时间与锁定、页面刷新后状态一致、多会话共享窗口，需要在目标里观察并留下记录。
- **工具面证据**：模型侧看到独立工具名与描述；未解锁时的失败是可读错误而不是以普通用户执行；解锁后普通命令仍走 `shell`，只有 `sudo_shell` 提权。

## 就绪条件

- 确定性证据：Node.js 支持 TypeScript type stripping 与 `node:test`；不需要 sudo、模型、网络或密钥。
- 真实 sudo 证据：本机有 `sudo`，当前用户在 sudo 组且 `sudo` 需要用户自己的密码；目标能启动服务并操作其设置界面与工具；不需要模型。
- 模型调用证据（可选更强）：目标能启动模型回合并暴露 `sudo_shell`；需要可用的模型密钥与网络。

## 不在这个能力里

HTTP 路由命名与请求形状、界面组件与布局、工具名与描述文案的具体措辞、前台/后台任务管线与输出截断预算、策略层如何禁用工具、任务名册上的来源标签、`sudo` 的安装与 sudoers 配置、polkit/`pkexec`/桌面弹框方案、每次调用的二次审批、root 输出的过滤或审计日志格式——这些实现方式由各目标细胞决定；但独立工具面、全局设置里的密码输入与状态展示、密码只存内存且经 stdin 注入、解锁后立即清 OS 时间戳、锁定时可读失败且不退回普通用户执行、热替换共享行为是上方验收契约与「目标验收门槛」的必需项，不能以“属于胶水”省掉；行为要求见 [NOTES.md](reference/NOTES.md)。
