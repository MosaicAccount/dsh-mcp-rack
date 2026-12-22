# @mosaicaccount/dsh-mcp-rack

DeepSeek Harness 的 MCP 服务管理插件。用一个页面统一管理外部 [MCP](https://modelcontextprotocol.io) 服务，工具以 `mcp__<服务名>__<工具名>` 注册给模型。

## 功能

- 在 **设置 → MCP** 中新增、修改、停用或删除 MCP 服务，不用手改 `cordis.yml`。
- 每行显示实时状态：连接中、已连接（含工具数）、重连中、连接失败、等待凭据等。
- 支持「测试」：真实建立一次连接并拉取工具列表，不影响正在运行的服务。
- 兼容现有配置：能读取并标明来自本插件、`mcp.json`、profile 补丁和旧版 `servers` 的条目，不会重复挂载。
- 支持官方 Web 与 Desktop profile，要求 DSH `0.3.0-rc.4` 至 `0.4.0` 之前。

## 安装

在 DeepSeek Harness Desktop 打开 **设置 → 插件 → 安装**，填入：

```text
github:MosaicAccount/dsh-mcp-rack
```

也可以用 CLI：

```sh
dsh plugin --profile web add github:MosaicAccount/dsh-mcp-rack
dsh plugin --profile desktop add github:MosaicAccount/dsh-mcp-rack
```

`dsh` 不在 PATH 中时，使用应用自带的 CLI：

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
```

GitHub 安装会在本地执行 `prepare` 构建 `lib/`。如果 pnpm 拦截了构建脚本：

- 在应用内安装时，点击失败提示里的 **允许这些脚本并重试**。
- 用 CLI 时，按 pnpm 打印的提示，把对应的 `allowBuilds` 行加到 profile 的 `pnpm-workspace.yaml` 后重试。

安装完成后打开 **设置 → MCP**。Web 用 CLI 安装后需要重启对应实例；Desktop 用 CLI 安装前请先完全退出应用。

## 使用

默认读取 `<DSH home>/mcp.json`，也可以直接在 **设置 → MCP** 中填写服务配置。

每条服务右侧都有 **测试** 和 **删除**：

- 测试只建立临时连接，不注册工具，也不会影响正在运行的服务。
- 删除会按条目来源修改对应位置：本插件的配置、`mcp.json` 或 profile 补丁。若条目由插件 bundle 提供，请到 **设置 → 插件** 停用对应插件。
- profile 补丁中已有的 MCP 服务也会显示，并标明来源；部分来源的配置需要到原文件中修改。

## 更新与卸载

```sh
dsh plugin --profile web update @mosaicaccount/dsh-mcp-rack
dsh plugin --profile desktop update @mosaicaccount/dsh-mcp-rack
```

也可以卸载后重新安装：

```sh
dsh plugin --profile web remove @mosaicaccount/dsh-mcp-rack
dsh plugin --profile desktop remove @mosaicaccount/dsh-mcp-rack
```

在 Desktop 中也可以直接使用插件管理器。卸载插件不会删除已经写进 `mcp.json` 或 profile 补丁的 MCP 服务配置。

## 开发

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## License

MIT
