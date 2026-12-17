# DeepSeek 网页工具集合

这是一个实验。它把 `deepseek_search` 和 `deepseek_fetch` 放在同一个 DeepSeek 集合中，并共享一份实现内核。集合不是组合工具，也不是安装包；每个工具的行为、描述和验收独立。

`search` 的描述和验收契约见 [search/README.md](search/README.md)，`fetch` 的见 [fetch/README.md](fetch/README.md)。为什么这样切分、共享内核放在哪里、证据能证明什么，记在 [NOTES.md](NOTES.md)。

已知服务约束：search 的 `localization` 当前要求合法 IP 地址，不是地区码；参考实现仍原样透传，不代服务端校验。详见 search 契约。

## 参考实现

两份工具都直接调用 DeepSeek 官方接口，行为定义在各自源码中；共用的传输在 `core/`。实现是源码参考，不是运行时包。目标可以只 port 一个工具，按自己的结构和验证重写它需要的共享代码。

参考实现使用 Node.js 的 TypeScript type stripping 和全局 `fetch` / `AbortSignal`，没有构建步骤，也没有第三方依赖。宿主只需要提供 API key，并把工具接到自己的回合和注册机制上。

## 验证

在这个目录里运行确定性测试：

```sh
node --test
```

测试使用注入的 fetch 和 `node:test`，不需要密钥，不访问网络。它不证明 DeepSeek 服务当前的行为，也不证明计费策略。

真实服务探针是单独的入口：

```sh
node live-probe.ts
```

先让环境里有 DeepSeek 密钥再运行。探针先调用一次 search，拿到 URL 后再调用一次 fetch，可能产生费用；它不属于默认测试。没有密钥时，探针在发出请求前退出。探针只验证一次真实调用链，不保证覆盖所有分支：默认不请求 search 正文，抓到的页面也可能没有超过正文预算。

## 范围

这里没有宿主的工具注册、模型 prompt、会话存储、密钥管理或 provider 路由；这些由移植目标按自己的结构实现。但工具必须分别注册给模型、schema 与准则必须写清参数约束（尤其 `localization` 的 IP 语义）、错误码与截断标记必须透出——这些用户/模型可观察行为是各工具验收契约的一部分，不能以“属于目标胶水”省掉；各 README 的「目标验收门槛」列出目标必须覆盖的确定性情形与真实服务探针要求。实验区里的目录和文件格式也不构成仓库级工具格式。
