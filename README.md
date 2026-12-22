# dsh-mcp-servers

给 DeepSeek Harness 挂外部 [Model Context Protocol](https://modelcontextprotocol.io) 服务：一份清单管多台服务，装完在 **设置 → MCP** 里增删改，工具以 `mcp__<服务名>__<工具名>` 出现在模型工具表里，和原生工具平级。

## 它有什么用

- **一份清单管所有 MCP 服务**：不用为每台服务写一行 `cordis.yml`，也不用改文件重启。
- **设置面板里即时增删改**：保存即挂载/卸载，只有改动的那台服务会重连。
- **一眼看到连接状态**：每个服务后面直接标出「连接中 / 已连接（N 个工具）/ 重连中（第 n/m 次）/ 连接失败」，失败原因就地展开；profile 补丁里已有的服务同样显示。
- **每一行都能手动测试**：点「测试」真实连接一次（不打断正在运行的实例），就地显示工具数量、耗时、服务端名称，或失败阶段与原因。
- **每一行都能删除**：本插件保存的条目直接删配置；`mcp.json` 的条目改写文件；profile 补丁插入的行改写 `cordis.patch.yml`。
- **已经配好的服务也能看到**：页面会把当前 profile 里已经在跑的 MCP 全部列出来——本插件保存的、`cordis.yml` / profile 补丁里直接插入的 bridge 行、`mcp.json` 文件、0.1.x 遗留的 `servers` 段。来源带标签；不是本插件保存的条目不在本页编辑配置，但同样可以测试与删除，也不会被重复挂载。
- **兼容现成的 `mcp.json`**：与其他 MCP 客户端同一格式，已有文件直接复用。
- **官方 Web 与 Desktop profile 都支持**：同一份插件，`dsh.client.platform` 与两个官方 profile 共用。
- **DSH 版本范围明确**：`engines.dsh: ">=0.2.1-rc.3 <0.3.0"`，不满足时安装会被 harness 拒绝。

## 连接状态

设置页面的每一行会显示 Host 从 MCP bridge 读到的实时连接状态：

| 状态 | 含义 |
| --- | --- |
| 连接中… | 正在建立首次连接、协商、拉取工具列表。 |
| 已连接 · N 个工具 | 连接正常，N 是该服务当前注册给模型的工具数量。 |
| 重连中 · 尝试 n/m | 连接中断，bridge 正在按退避策略重试；旁边会显示最后一次错误。 |
| 连接失败 | 重试预算耗尽（或重连被关闭）后放弃；旁边是失败原因。 |
| 等待凭据 | 服务声明的凭据还没有配置好。 |
| 已停止 | 实例已经关闭。 |
| 已停用 | 条目保留配置但不挂载，因此没有连接。 |

状态来自 `@deepseek-ai/dsh-mcp-client` 的连接状态单元格，走本插件条目的只读
`connections` 投影到达页面，不需要轮询。**bridge 0.2.2 之前没有这个导出**：在那些版本上，
页面退回显示插件的启动结果（连接中 / 已连接 / 连接失败），其余功能不变。

## 手动测试与删除

每一行右侧都有「测试」和「删除」：

- **测试**会用该行的存储配置真实连接一次：建立传输、`initialize`、拉取工具列表，然后断开。
  它不注册工具、不占名称空间，也不碰正在运行的实例。结果显示工具数量、耗时、服务端
  自报的名称和版本；失败时显示卡住的阶段（连接 / 列工具）与原因。需要 bridge 0.2.2 或
  更新版本。
- **删除**按条目所在的配置层处理：
  - 本插件保存的条目：从 `mcpServers` 里删掉（与页面原有的删除完全一致）。
  - `mcp.json` 里的条目：只删掉文件里的那一条，其他条目与顶层字段保持不变。
  - profile 补丁或 harness home 补丁（`~/.dsh/cordis.patch.yml`）插入的 bridge 行：在
    这两个补丁文件里找到对应的 `insert` 行并删掉；注释、其他行与其他配置原样保留。有
    HMR 时文件监听会立即重载，没有时运行中的实例会当场停掉、文件在下次启动生效。注意
    home 补丁对所有 profile 生效，删掉其中一行会同时影响其他 profile。
  - 由 bundle 层或 `cordis.yml` 插入的行不归用户所有：删除会明确报告来源，需要在
    **设置 → 插件** 里停用对应 bundle。
  - 旧版 `servers` 层：通过 harness 的配置编辑器改写本插件条目，插件会重启一次。

这些操作走一条同源 HTTP 路由（`/mcp-servers/action`），并用 Host 每次激活随机生成、
只出现在设置文档里的令牌校验调用方。拿不到令牌的页面既不能探测也不能删除。

## 通过 GitHub 安装

仓库：`github:MosaicAccount/dsh-mcp-servers`

```sh
dsh plugin --profile web add github:MosaicAccount/dsh-mcp-servers
dsh plugin --profile desktop add github:MosaicAccount/dsh-mcp-servers
```

`dsh` 不在 PATH 里时用应用自带的 CLI：
`"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"`。
不想退出 Desktop 时，也可以用它自己的 **设置 → 插件 → 安装**，地址栏填同一个 `github:MosaicAccount/dsh-mcp-servers`。

两个注意点：

1. **GitHub 安装需要跑仓库的 `prepare` 脚本构建 `lib/`**（构建产物不在 git 里）。pnpm 默认拦下依赖的构建脚本，第一次安装会以 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED` 失败，并打印出需要写入的那一行。把它原样加进 profile 的 `pnpm-workspace.yaml`，再重跑安装：

   ```yaml
   # <harness home>/profiles/<web|desktop>/pnpm-workspace.yaml
   allowBuilds:
     "dsh-mcp-servers@https://codeload.github.com/MosaicAccount/dsh-mcp-servers/tar.gz/<commit>": true
   ```

   键里带具体提交（pnpm 把批准固定到那次提交），所以**直接复制 pnpm 打印的那一行**最省事；更新到新提交时，若要跑新提交的构建脚本，需要按同样方式再加一行。也可以安装失败后，在 **设置 → 插件** 里点“允许这些脚本并重试”。

2. **官方 Desktop 的 profile 归 Electron 应用所有**：用 CLI 安装前先打开一次 Desktop 初始化 profile、再完全退出；用应用内插件管理器则不用退出。

装完重启 harness（Web 实例或 Desktop），打开 **设置 → MCP**。默认读 `<harness home>/mcp.json`，也可以直接在页面里添加服务。

## 更新

```sh
dsh plugin --profile web update dsh-mcp-servers
dsh plugin --profile desktop update dsh-mcp-servers
```

或者重新执行一次安装命令再重启。要把版本钉在某个分支或提交上，把地址写成
`github:MosaicAccount/dsh-mcp-servers#<branch|commit>`（例如默认分支还没合并这次改动时，
用 `github:MosaicAccount/dsh-mcp-servers#fix/malformed-config-bricks-boot`）。

更新后重启对应实例（Web 实例或 Desktop）生效。

## 卸载

```sh
dsh plugin --profile web remove dsh-mcp-servers
dsh plugin --profile desktop remove dsh-mcp-servers
```

Desktop 用 CLI 前同样要先完全退出应用（或直接用应用内插件管理器卸载）。卸载会移除插件行和它创建的服务实例；已经写进 profile 补丁的 `mcpServers` 配置会保留，需要彻底清理就手动删掉那一段。

## 许可证

MIT
