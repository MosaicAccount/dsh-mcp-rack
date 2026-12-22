/**
 * MCP 服务注册表：外部 Model Context Protocol 服务清单的唯一所有者。
 *
 * 插件从三个地方解析这份清单，优先级从低到高：
 *
 * 1. harness home 下的 `mcp.json` 文件（激活时只读一次）；
 * 2. 本条目 Config 里 0.1.x 遗留的 `servers` 层（旧 `settings.yaml` 的段被 harness
 *    一次性导入到这里），让老用户升级后不丢服务；
 * 3. 本条目 Config 里的 `mcpServers` 层——唯一可从页面写入的层，标记为 volatile，
 *    因此写入会就地热更新而不重挂插件。
 *
 * 随后为每个启用的服务实例化一份 `@deepseek-ai/dsh-mcp-client` 子插件（模块本身仍由
 * Loader 按名字解析）。因此在设置页面里保存会立即生效，既不用改文件也不用重启
 * harness。
 *
 * 插件还把每个服务的**连接状态**投影给设置页面：bridge 的状态单元格
 * （`connectionStatusOf`）变化时写入只读的 `connections` volatile 层，并补发一条
 * `settings/document-updated` 让浏览器重读表单；旧版 bridge 没有状态单元格，就退回
 * 本插件记录的启动结果。
 *
 * 设置页面上的「测试」与「删除」不写设置表单：它们经一条同源 HTTP 路由到达（见
 * {@link ./actions.ts}），由每次激活随机生成、只出现在设置文档里的令牌校验调用方。
 * 删除按条目所在的配置层处理：本插件条目走设置表单，`mcp.json` 改写文件，profile
 * 补丁插入的 bridge 行改写补丁文件，旧版 `servers` 层走配置编辑器。
 *
 * 这里**不**把每个服务挂成 Loader 条目：settings 的配置写入会在 Host 侧
 * `loader.await()` 上等待所有条目 settle，而 bridge 的 `apply()` 会阻塞到首次 MCP
 * 连接完成。一个"能启动但一直不说话"的服务命令会让那次写入永远不返回，设置页面从此
 * 卡在"保存中"。子插件不在 Loader 树里，因此连接的快慢只影响该服务自己的工具何时
 * 出现，不会拖住别人的配置写入。
 *
 * 0.2.x 的设置命名空间就是 Loader 条目 id（由 `cordis.patch.yml` 固定为
 * `mcp-servers`），条目 Config schema 即设置段；浏览器通过 `ctx.configForms` 读写它。
 * 本插件关掉按 schema 自动生成的表单——我们有自己的 MCP 设置页面。
 *
 * 子插件都是运行时创建的，而 `Loader.write()` 是空操作，所以本插件创建的任何内容都
 * 不可能被写回组合文件；插件卸载时 Cordis 会连同它创建过的每一个子插件一起拆掉。
 *
 * @module dsh-mcp-servers
 */

import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context, Fiber, Plugin, Volatile } from '@deepseek-ai/cordis'
// 纯类型导入：把下面用到的 `loader` 与 `settings` 两个 Context 合并带进来。
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import {
  registerActionRoute,
  removeInsertedRow,
  removeJsonServer,
  probeResultOf,
  writeTextAtomic,
} from './actions.ts'
import type {
  McpActionHandler,
  McpDeleteResult,
  McpTestResult,
} from './actions.ts'
import {
  ComposedServersSchema,
  McpConnectionSchema,
  McpServerSchema,
  connectionViewOf,
  definitionFromBridgeConfig,
  emptyComposedServers,
  emptyConnections,
  mergeServers,
  partitionServers,
  readConfigFile,
  readServers,
  resolveConfigPath,
  toMcpClientConfig,
} from './servers.ts'
import type {
  ComposedServers,
  McpConnectionView,
  McpServersResult,
} from './servers.ts'
import type { McpServerDefinition } from './types.ts'

export type { McpServerDefinition, McpTransport } from './types.ts'
export {
  ComposedServersSchema,
  MCP_CONFIG_FILENAME,
  MCP_CONFIG_SERVERS_KEY,
  McpConnectionSchema,
  McpServerSchema,
  SERVER_NAME_PATTERN,
  connectionViewOf,
  definitionFromBridgeConfig,
  emptyComposedServers,
  emptyConnections,
  mergeServers,
  partitionServers,
  readConfigFile,
  readServers,
  resolveConfigPath,
  resolveTransport,
  toMcpClientConfig,
} from './servers.ts'
export type {
  ComposedServers,
  McpConnectionState,
  McpConnectionView,
  McpServersResult,
  ServersLayer,
} from './servers.ts'
export type { McpClientConfig, McpClientHttpConfig, McpClientStdioConfig } from './servers.ts'
export { DSH_HOME_DIR_NAME, DSH_HOME_ENV, resolveDshHome } from './home.ts'

/** Cordis 插件名，供 Loader 诊断信息使用。 */
export const name = 'mcp-servers'

/** 必需服务：每个服务的 bridge 行要挂载进去的那棵条目树。 */
export const inject = ['loader']

/**
 * 按服务名解析并实例化的 bridge 包。
 *
 * 它是由这个字符串经 Loader 解析出来的，而不是被 `import` 进来的——也就是说静态
 * 扫描工具看不到这层关系：组合本插件的部署必须能按名字解析到这个 bridge 包。这也是
 * 本包 Host 产物可以保持零运行期 import 的原因。
 */
export const MCP_CLIENT_PACKAGE = '@deepseek-ai/dsh-mcp-client'

/**
 * harness home 层的补丁文件名。它和 profile 自己的补丁是两个文件：部署里很多 MCP
 * bridge 行走的是 home 层（用户放一次、所有 profile 共用），删除时必须两处都找。
 */
const HOME_PATCH_FILENAME = 'cordis.patch.yml'

/**
 * 写一个 volatile 配置引用。
 *
 * 公开的 `Volatile<T>` 类型只暴露 `get()`；就地提交走的是 Loader 与 schemastery 共用的
 * 全局 symbol 协议（`Symbol.for('cosmokit.volatile.write')`）。只读投影层必须由 Host
 * 在激活时就地填值，而它不经过 Loader 的配置提交，所以这里直接借用同一个协议——不引入
 * 任何运行期依赖，也不改变 Loader 拥有的引用身份。
 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/**
 * 把值写进一个 volatile 引用；传入的不是引用（纯函数测试里的普通对象）时静默跳过。
 * @param ref - volatile 引用。
 * @param value - 新的只读快照。
 */
function setVolatileValue(ref: unknown, value: unknown): void {
  if (typeof ref !== 'object' || ref === null) return
  const write: unknown = Reflect.get(ref, VOLATILE_WRITE)
  if (typeof write === 'function') (write as (next: unknown) => void).call(ref, value)
}

/**
 * 部署行扫描结果：服务定义，以及每条定义对应的活 fiber。
 *
 * fiber 用来读取 bridge 的连接状态；还没激活的行只有原始配置，没有 fiber。
 */
export interface DeploymentScan {
  /** 按 `serverName` 索引的存储态定义。 */
  servers: Record<string, McpServerDefinition>
  /** 按同一 `serverName` 索引的 bridge fiber。 */
  fibers: Map<string, Fiber>
  /** 按同一 `serverName` 索引的 Loader 行；删除时要用它的补丁 id。 */
  entries: Map<string, Entry>
}

/**
 * 扫描部署在 profile patch / `cordis.yml` 里、由**别人的行**挂载的 MCP 服务。
 *
 * 这些行不归本插件所有，但它们确实在跑；设置页面要把它们列出来（只读），用户才看得到
 * "profile 里已经配好的 MCP"。只收根 Loader 树里的行：Agent 预设等子树里的 MCP 行是
 * 会话级的，不属于部署清单。
 * @param ctx - 携带 `loader` 服务的上下文。
 * @returns 按 `serverName` 索引的存储态定义，以及它们对应的 fiber。
 */
export function scanDeployment(ctx: Context): DeploymentScan {
  const servers: Record<string, McpServerDefinition> = {}
  const fibers = new Map<string, Fiber>()
  const entries = new Map<string, Entry>()
  // 本插件那一行所在的 include 树就是"这个部署"的树；Agent 预设等子树里的 MCP 行
  // 是会话级的，不参与部署清单。
  const ownTree = ctx.fiber.entry?.parent.tree
  for (const entry of ctx.loader.entries()) {
    if (entry.options.name !== MCP_CLIENT_PACKAGE) continue
    if (ownTree !== undefined && entry.parent.tree !== ownTree) continue
    // 已经激活的行给出解析后的配置（默认值齐全）；还没激活的退回升级前的原始配置。
    const config: unknown = entry.fiber?.config ?? entry.options.config
    const definition = definitionFromBridgeConfig(config)
    if (definition === undefined) continue
    const serverName = (config as Record<string, unknown>).serverName
    if (typeof serverName !== 'string' || Object.hasOwn(servers, serverName)) continue
    servers[serverName] = definition
    entries.set(serverName, entry)
    if (entry.fiber !== undefined) fibers.set(serverName, entry.fiber)
  }
  return { servers, fibers, entries }
}

/**
 * 只取部署行的服务定义。
 * @param ctx - 携带 `loader` 服务的上下文。
 * @returns 按 `serverName` 索引的存储态定义。
 */
export function scanDeploymentServers(ctx: Context): Record<string, McpServerDefinition> {
  return scanDeployment(ctx).servers
}

/** 注册表的配置，也就是本插件 Loader 条目的设置段。 */
export interface Config {
  /** 用于填充 base 层的 `mcp.json` 路径；默认 `<harness home>/mcp.json`。 */
  path?: string
  /**
   * 可写层：MCP 设置页面编辑的服务，覆盖文件层与遗留的 `servers` 层。
   *
   * 标记为 volatile，因此页面写入由 Loader 就地提交进这个引用：值变了，插件不重挂，
   * 只收到一条 `loader/volatile-update`。运行期这里是 volatile 引用（用 `.get()` 读）；
   * 纯函数调用方（组合代码、测试）可以直接给普通映射，{@link readServers} 两种都认。
   */
  mcpServers?: Volatile<Record<string, McpServerDefinition>> | Record<string, McpServerDefinition>
  /**
   * 0.1.x 兼容层：旧 `settings.yaml` 里 `mcp-servers` 段的服务。
   *
   * harness 升级时会把那一段一次性导入本字段。它参与生效清单，但不归设置页面编辑。
   */
  servers?: Record<string, McpServerDefinition>
  /**
   * 只读投影层：不归设置页面写、但已经参与生效清单的服务。
   *
   * Host 在激活与每次配置变化时扫描 Loader 树（profile patch / `cordis.yml` 里直接插入
   * 的 `@deepseek-ai/dsh-mcp-client` 行）、`mcp.json` 文件层与遗留 `servers` 层，把结果
   * 写进这个 volatile 字段。设置页面因此能把"profile 里已经配好、但由部署维护"的 MCP
   * 服务列出来（只读），而不是让它们凭空消失。它永远不会被页面或组合持久化。
   */
  composedServers?: Volatile<ComposedServers> | ComposedServers
  /**
   * 连接状态投影：按服务名给出当前连接状态，供设置页面显示"已连接 / 连接中 / 重连中 /
   * 失败"。
   *
   * 它同样是只读 volatile 层：Host 从 bridge 的连接状态单元格（以及旧版 bridge 的启动
   * 结果）推导后写入，页面只读展示。状态变化不是一次配置写入，所以 Host 在状态真正变化
   * 时补发 `settings/document-updated`，让浏览器重读这份表单。
   */
  connections?: Volatile<Record<string, McpConnectionView>> | Record<string, McpConnectionView>
  /**
   * 手动操作的一次性令牌。Host 每次激活随机生成并就地写入；设置页面只能读，随
   * 测试/删除请求一起带回，用来证明调用方已经通过 harness 认证。
   */
  actionToken?: Volatile<string> | string
}

/** 注册表配置在组合文档里的原始形状：volatile 层在这里仍是普通映射。 */
export interface ConfigInput {
  /** 用于填充 base 层的 `mcp.json` 路径；默认 `<harness home>/mcp.json`。 */
  path?: string
  /** 可写层的原始映射；Loader 校验后交给插件的会是同名 volatile 引用。 */
  mcpServers?: Record<string, McpServerDefinition>
  /** 0.1.x 兼容层的原始映射。 */
  servers?: Record<string, McpServerDefinition>
}

/** 注册表配置的 schema；条目 id 即设置命名空间。 */
export const Config: z<ConfigInput, Config> = z.object({
  path: z.string(),
  mcpServers: z.dict(McpServerSchema).default({}).volatile(),
  servers: z.dict(McpServerSchema),
  // 只读投影：Loader 为它创建 volatile 引用，Host 在激活时就地填值，页面只读展示。
  composedServers: ComposedServersSchema.default(emptyComposedServers()).volatile(),
  connections: z.dict(McpConnectionSchema).default(emptyConnections()).volatile(),
  // 手动操作的一次性令牌：Host 每次激活随机生成，页面从设置文档读取后随请求带回。
  actionToken: z.string().default('').volatile(),
})

/** 一条已挂载的服务：bridge 子插件的 fiber，以及创建它时使用的确切配置。 */
interface Mount {
  fiber: Fiber
  config: string
  /**
   * bridge 启动（首次连接与首次工具同步）的结果。连接状态单元格出现之前，设置页面
   * 用它兜底；旧版 bridge 则始终用它。
   */
  startup: 'starting' | 'connected' | 'failed'
  /** 启动失败原因，仅在 `startup === 'failed'` 时有值。 */
  error: string | undefined
}

/**
 * bridge 暴露的连接状态单元格（`connectionStatusOf()` 的返回值）。
 *
 * 只用最小可读面：状态读取与变化订阅。它是 bridge 的运行期对象，不是本包的依赖，因此
 * 这里按结构收窄，读不到就当作旧版 bridge 处理。
 */
interface StatusHandle {
  /** 当前状态值。 */
  current: () => unknown
  /** 订阅后续状态；返回取消订阅的 disposer。 */
  onChange: (callback: (next: unknown) => void) => () => void
}

/** 从 bridge 模块命名空间里拿到的状态读取器。 */
type StatusProbe = (fiber: unknown) => StatusHandle | undefined

/** bridge 导出的一次性探测函数（`probeServer`）。 */
type ProbeFunction = (ctx: unknown, config: unknown, options?: unknown) => Promise<unknown>

/** 一条服务定义所在的配置层；手动删除按层选择改哪个文件。 */
interface ServerOrigin {
  source: 'deployment' | 'own' | 'file' | 'legacy'
  /** 存储态定义；部署行的原始配置读不出来时为 undefined。 */
  definition: McpServerDefinition | undefined
  /** 部署行对应的 Loader 条目。 */
  entry: Entry | undefined
}

/** 本插件用到的 `configEditor` 面：只用来改写自己条目里的非 volatile 配置。 */
interface ConfigEditorLike {
  edit: (
    entry: Entry,
    change: (
      current: Record<string, unknown>,
      inherited: Record<string, unknown>,
    ) => Record<string, unknown>,
  ) => Promise<void>
}

/** 把 bridge 的模块命名空间解析成 Cordis 插件，并按服务实例化。 */
interface BridgeLoader {
  /** 解析并缓存 bridge 插件；解析失败会拒绝每一次调用。 */
  plugin: () => Promise<Plugin>
  /**
   * bridge 导出的连接状态读取器；0.2.2 之前的 bridge 没有这个导出，此时解析为
   * undefined，状态回退到本插件记录的启动结果。
   */
  statusProbe: () => Promise<StatusProbe | undefined>
  /**
   * bridge 导出的一次性探测函数；0.2.2 之前没有这个导出，手动测试会明确报告不支持。
   */
  probe: () => Promise<ProbeFunction | undefined>
}

/**
 * 从 bridge 的模块命名空间里取出连接状态读取器。
 *
 * 导出名与返回形状都按结构判断：这个模块来自部署的解析闭包，版本不受本包控制。
 * @param module - `loader.import()` 拿到的模块命名空间。
 * @returns 收窄后的读取器；旧版 bridge 返回 undefined。
 */
function statusProbeOf(module: unknown): StatusProbe | undefined {
  if (typeof module !== 'object' || module === null) return undefined
  const probe: unknown = Reflect.get(module, 'connectionStatusOf')
  if (typeof probe !== 'function') return undefined
  return (fiber) => {
    try {
      const handle: unknown = (probe as (value: unknown) => unknown)(fiber)
      if (typeof handle !== 'object' || handle === null) return undefined
      const current: unknown = Reflect.get(handle, 'current')
      const onChange: unknown = Reflect.get(handle, 'onChange')
      if (typeof current !== 'function' || typeof onChange !== 'function') return undefined
      return {
        current: () => (current as () => unknown).call(handle),
        onChange: callback => (onChange as (listener: unknown) => () => void).call(handle, callback),
      }
    } catch {
      // 状态读取只是展示用的附加信息；读不到不影响服务的挂载与工具。
      return undefined
    }
  }
}

/**
 * 通过 Loader 自己那套模块解析（profile / installation 的闭包）加载 bridge 模块。
 *
 * 这里不 `import '@deepseek-ai/dsh-mcp-client'`：本包发布出去时并不携带 bridge 的
 * 依赖，只有部署的解析闭包才找得到它。
 * @param ctx - 携带 `loader` 服务的上下文。
 * @returns 按需解析并缓存插件对象与状态读取器的加载器。
 */
function bridgeLoader(ctx: Context): BridgeLoader {
  let module: Promise<unknown> | undefined
  let plugin: Promise<Plugin> | undefined
  let status: Promise<StatusProbe | undefined> | undefined
  let probe: Promise<ProbeFunction | undefined> | undefined
  const load = (): Promise<unknown> => module ??= ctx.loader.import(MCP_CLIENT_PACKAGE)
  return {
    plugin: () => plugin ??= load().then(namespace => ctx.loader.unwrapExports(namespace) as Plugin),
    statusProbe: () => status ??= load().then(statusProbeOf).catch(() => undefined),
    probe: () => probe ??= load().then(probeFunctionOf).catch(() => undefined),
  }
}

/**
 * 从 bridge 的模块命名空间里取出一次性探测函数。
 * @param module - `loader.import()` 拿到的模块命名空间。
 * @returns 收窄后的探测函数；旧版 bridge 返回 undefined。
 */
function probeFunctionOf(module: unknown): ProbeFunction | undefined {
  if (typeof module !== 'object' || module === null) return undefined
  const probe: unknown = Reflect.get(module, 'probeServer')
  return typeof probe === 'function' ? probe.bind(module) as ProbeFunction : undefined
}

/**
 * 为每个启用的服务实例化一份 bridge 子插件，更新配置发生变化的实例，移除服务已删除
 * 或已停用的实例。收敛是幂等的：投影出的配置没变的服务会保留正在运行的实例，连同它
 * 已经发现的工具。
 *
 * 子插件不进入 Loader 树，因此 bridge 的启动（它会等到首次 MCP 连接完成）不会进入
 * 配置写入所等待的 `loader.await()`。
 * @param ctx - 携带 `loader` 服务的上下文。
 * @param mounted - 按服务名索引的已挂载实例，就地修改。
 * @param servers - 要收敛到的服务清单。
 * @param report - 记录一次失败；同一条原因只会被记录一次。
 * @param bridge - bridge 的解析器；默认按本上下文懒加载一份。
 * @param changed - 实例集合或启动结果变化后的通知；用于刷新连接状态投影。
 */
export async function reconcile(
  ctx: Context,
  mounted: Map<string, Mount>,
  servers: Record<string, McpServerDefinition>,
  report: (problem: string) => void = problem => { ctx.logger.error(problem) },
  bridge: BridgeLoader = bridgeLoader(ctx),
  changed: () => void = () => {},
): Promise<void> {
  const desired = new Map(
    Object.entries(servers).filter(([, definition]) => definition.enabled !== false),
  )

  for (const [serverName, mount] of [...mounted]) {
    if (desired.has(serverName)) continue
    mounted.delete(serverName)
    await mount.fiber.dispose()
  }

  for (const [serverName, definition] of desired) {
    const config = toMcpClientConfig(serverName, definition)
    const serialized = JSON.stringify(config)
    const existing = mounted.get(serverName)
    if (existing !== undefined) {
      if (existing.config === serialized) continue
      // 改配置只会重启这一份子插件；没变化的服务继续运行。
      mounted.delete(serverName)
      await existing.fiber.dispose()
    }
    let plugin: Plugin
    try {
      plugin = await bridge.plugin()
    } catch (error: unknown) {
      // bridge 解析不到是部署问题，不是这一条服务的问题：报告后不再重试同一批服务。
      report(`mcp-servers: cannot load ${MCP_CLIENT_PACKAGE}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const fiber = ctx.plugin(plugin, config)
    const mount: Mount = { fiber, config: serialized, startup: 'starting', error: undefined }
    mounted.set(serverName, mount)
    // 子插件的 apply 可能失败（例如 serverName 撞车）。Cordis 会记录 fiber 状态，
    // 这里只把失败带进同一条去重报告通道；启动的快慢完全不影响本插件。启动结果同时
    // 是连接状态投影的兜底：旧版 bridge 没有状态单元格，页面看到的就是它。
    void Promise.resolve(fiber).then(() => {
      mount.startup = 'connected'
      changed()
    }, (error: unknown) => {
      mount.startup = 'failed'
      mount.error = error instanceof Error ? error.message : String(error)
      report(`mcp-servers: server "${serverName}" failed to start: ${mount.error}`)
      changed()
    })
  }
  changed()
}

/**
 * 解析最低的两个配置层：`mcp.json` 文件层，以及 0.1.x 遗留的 `servers` 配置层。
 *
 * 两层都逐条过滤：能挂载的进 `servers`，其余进 `problems`。这里不抛错——这两层都
 * 来自用户可编辑的数据，一条坏条目不该阻止 harness 启动（详见 {@link readConfigFile}）。
 * @param config - 解析后的插件配置。
 * @returns 可挂载的基础服务清单、所有被跳过条目的原因，以及两层各自可用的条目。
 */
export function resolveBaseServers(config: Config): BaseServers {
  const file = readConfigFile(resolveConfigPath(config.path))
  const legacy = partitionServers(readServers(config.servers))
  return {
    servers: mergeServers(legacy.servers, file.servers),
    problems: [
      ...file.problems,
      ...legacy.problems.map(problem => `legacy "servers" layer: ${problem}`),
    ],
    file: file.servers,
    legacy: legacy.servers,
  }
}

/** 基础层解析结果：合并后的清单，加上页面只读展示需要的两层明细。 */
export interface BaseServers extends McpServersResult {
  /** `mcp.json` 文件层里可挂载的条目。 */
  file: Record<string, McpServerDefinition>
  /** 0.1.x 遗留 `servers` 层里可挂载的条目。 */
  legacy: Record<string, McpServerDefinition>
}

/**
 * 保持每个启用的服务有一份 bridge 子插件在运行，并跟随设置页面写入的 volatile
 * 配置热更新。
 *
 * 子插件的创建与销毁会被 await，但它们的**启动**（首次 MCP 连接）不会：bridge 的
 * `apply()` 阻塞到自己连上服务为止，把它放进 Loader 树会让一次设置写入陪着等到
 * 超时。启动失败的服务——命令没装、或者名称已被别处占用——会被记录并跳过，而不是让
 * 整个插件激活失败：一个坏服务不该拖垮设置页面和其他所有服务。
 * @param ctx - 携带 `loader` 服务的上下文。
 * @param config - 解析后的插件配置；`mcpServers` 是就地更新的 volatile 引用。
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  let base = resolveBaseServers(config)
  const mounted = new Map<string, Mount>()
  const bridge = bridgeLoader(ctx)

  // ---- 连接状态投影 ----
  //
  // bridge 为每个服务实例维护一个连接状态单元格，`connectionStatusOf(fiber)` 暴露出
  // 它。读取器从部署里那份 bridge 模块取：本包不 import 它，旧版 bridge 没有这个导出
  // 时返回 undefined，状态就退回本插件记录的启动结果。
  let probe: StatusProbe | undefined
  /** 是否已经问过 bridge 要状态读取器；旧版 bridge 给出的是 undefined。 */
  let probed = false
  let probing = false
  let disposed = false
  let scheduled = false
  let announceTimer: ReturnType<typeof setTimeout> | undefined
  let announcedRevision = 0
  /** 上一次发布的投影；序列化相同就不写 volatile 引用、也不打扰设置页面。 */
  let lastConnections = ''
  /** 当前已订阅的状态单元格，按服务名索引。 */
  const subscriptions = new Map<string, { handle: StatusHandle; off: () => void }>()
  /** 已经挂过"启动完成后再刷新"钩子的部署行 fiber，按服务名索引。 */
  const deploymentWatched = new Map<string, Fiber>()

  const ensureProbe = (): void => {
    if (probed || probing) return
    probing = true
    void bridge.statusProbe().then((resolved) => {
      probing = false
      probed = true
      probe = resolved
      scheduleConnections()
    }, () => { probing = false; probed = true })
  }

  /**
   * 告诉浏览器：本条目设置表单里的值变了。
   *
   * 连接状态写在 volatile 投影层，不是一次配置写入，因此 Loader 不会发出
   * `settings/document-updated`。设置页面的镜像只在这个事件上重读 `settings.describe`，
   * 所以状态真正变化时要补一条：否则页面会一直显示打开那一刻的状态。短时间内连续变化
   * （连接 → 连上、重连退避）合并成一次。
   */
  const announce = (): void => {
    if (announceTimer !== undefined || ctx.get('settings') === undefined) return
    announceTimer = setTimeout(() => {
      announceTimer = undefined
      if (disposed) return
      announcedRevision += 1
      // 设置命名空间是条目的 `options.id`（profile 补丁里的行 id），不是 Loader 为
      // 嵌套 include 树生成的 `entry.id`；dsh-settings 用前者发布表单。
      ;(ctx.emit as unknown as (event: string, ns: string, revision: number) => void)(
        'settings/document-updated',
        ctx.fiber.entry?.options.id ?? 'mcp-servers',
        announcedRevision,
      )
    }, 250)
  }

  /** bridge 启动结果的兜底投影；旧版 bridge 上这就是页面能看到的全部状态。 */
  const fallbackView = (mount: Mount): McpConnectionView => {
    switch (mount.startup) {
      case 'connected':
        return { state: 'connected' }
      case 'failed':
        return {
          state: 'failed',
          ...mount.error === undefined ? {} : { lastError: mount.error },
        }
      case 'starting':
        return { state: 'connecting' }
    }
  }

  const subscribeStatus = (handle: StatusHandle): { handle: StatusHandle; off: () => void } => ({
    handle,
    off: handle.onChange(() => { scheduleConnections() }),
  })

  /**
   * 汇总当前连接状态，并让订阅跟着活实例走。
   *
   * 本插件挂载的服务总有一份兜底状态；部署行由 Loader 启动，没有兜底可给，读不到状态
   * 单元格就不展示（宁可不显示，也不猜）。
   */
  const collectConnections = (): Record<string, McpConnectionView> => {
    const deployment = scanDeployment(ctx)
    if (mounted.size > 0 || deployment.fibers.size > 0) ensureProbe()
    const views: Record<string, McpConnectionView> = {}
    const live = new Map<string, StatusHandle>()

    const read = (name: string, fiber: unknown, fallback: McpConnectionView | undefined): void => {
      const handle = probe?.(fiber)
      if (handle !== undefined) {
        const view = connectionViewOf(handle.current())
        if (view !== undefined) {
          views[name] = view
          live.set(name, handle)
          return
        }
      }
      if (fallback !== undefined) views[name] = fallback
    }

    for (const [name, mount] of mounted) read(name, mount.fiber, fallbackView(mount))
    for (const [name, fiber] of deployment.fibers) {
      if (Object.hasOwn(views, name)) continue
      read(name, fiber, undefined)
      // 部署行的状态单元格要等 bridge 启动完成才注册。行还没 settle 时先挂一个钩子，
      // 等它启动完再刷新一次，否则这份状态要等到下一次配置变化才会出现。
      if (deploymentWatched.get(name) !== fiber) {
        deploymentWatched.set(name, fiber)
        void Promise.resolve(fiber).then(() => { scheduleConnections() }, () => { scheduleConnections() })
      }
    }
    for (const name of [...deploymentWatched.keys()]) {
      if (!deployment.fibers.has(name)) deploymentWatched.delete(name)
    }

    // 句柄变了（服务重启、热更新）就换一份订阅；实例消失就退订。
    for (const [name, entry] of [...subscriptions]) {
      const handle = live.get(name)
      if (handle === undefined) {
        entry.off()
        subscriptions.delete(name)
        continue
      }
      if (entry.handle === handle) continue
      entry.off()
      subscriptions.set(name, subscribeStatus(handle))
    }
    for (const [name, handle] of live) {
      if (!subscriptions.has(name)) subscriptions.set(name, subscribeStatus(handle))
    }
    return views
  }

  /** 重新计算并发布连接状态；没有变化时什么也不做。 */
  const publishConnections = (): void => {
    if (disposed) return
    const next = collectConnections()
    const serialized = JSON.stringify(next)
    if (serialized === lastConnections) return
    lastConnections = serialized
    setVolatileValue(config.connections, next)
    announce()
  }

  /** 合并同一个微任务里的多次状态变化。 */
  const scheduleConnections = (): void => {
    if (scheduled || disposed) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      publishConnections()
    })
  }

  ctx.effect(() => () => {
    disposed = true
    if (announceTimer !== undefined) {
      clearTimeout(announceTimer)
      announceTimer = undefined
    }
    for (const entry of subscriptions.values()) entry.off()
    subscriptions.clear()
  }, 'mcp-servers: connection status')

  // 只读投影：把"已经在跑、但不归本插件写"的服务发布给设置页面（部署插入的 bridge
  // 行、mcp.json 文件层、0.1.x 遗留 servers 层）。页面因此能把当前 profile 里已经配好
  // 的 MCP 列出来，而不是只列本插件自己写的那一层。
  let lastComposed = ''
  const publishComposed = (): void => {
    const next: ComposedServers = {
      deployment: scanDeploymentServers(ctx),
      file: base.file,
      legacy: base.legacy,
    }
    const serialized = JSON.stringify(next)
    if (serialized === lastComposed) return
    lastComposed = serialized
    setVolatileValue(config.composedServers, next)
    // 只读层变化同样不是一次配置写入；让设置页面重读，才能看到新出现的部署行。
    announce()
  }
  publishComposed()
  publishConnections()
  // 首次激活时别的行可能还没 settle（解析后的配置才有默认值、!!js 才有结果），补一次投影。
  ctx.effect(() => {
    const timer = setTimeout(() => {
      publishComposed()
      scheduleConnections()
    }, 0)
    return () => { clearTimeout(timer) }
  }, 'mcp-servers: composed projection refresh')

  // 同一条问题只报一次：首次收敛、volatile 热更新与重新挂载都会各跑一遍，逐条刷屏
  // 会把真正有用的诊断淹掉。
  const reported = new Set<string>()
  const report = (problem: string): void => {
    if (reported.has(problem)) return
    reported.add(problem)
    ctx.logger.error(problem)
  }
  for (const problem of base.problems) report(problem)

  // 0.1.x 升级路径：旧 settings.yaml 的段被导入本条目的 `servers` 字段。它照样生效，
  // 但可写层已经是 `mcpServers`，提示用户把条目搬过去才能从页面编辑。
  if (Object.keys(readServers(config.servers)).length > 0) {
    ctx.logger.warn(
      'mcp-servers: the legacy "servers" config layer is still mounted; '
      + 'move those entries to "mcpServers" so the MCP settings page can edit them',
    )
  }

  // 在任何 await 之前注册：即使首次挂载失败，本插件创建过的子插件也都会被拆掉。
  // Cordis 会在父 fiber 卸载时回收子 fiber；这里显式拆一遍，让本次收敛里创建到一半
  // 的实例也能立即停下，而不是等父级清理。
  ctx.effect(() => () => {
    const pending = [...mounted.values()].reverse()
    mounted.clear()
    return (async () => {
      for (const mount of pending) await mount.fiber.dispose()
    })()
  }, 'mcp-servers: bridge plugins')

  /**
   * 生效清单：volatile 层覆盖遗留层，遗留层覆盖文件层。
   *
   * 部署里已经由独立 bridge 行提供的名字不再重复挂载——否则 bridge 会以 serverName
   * 冲突为由拒绝第二份实例。这也正是"把 profile 里已有的行迁到页面"的约束：先把那条
   * 行从 profile 补丁里删掉，页面上的条目才会真正接管。
   */
  const source = (): McpServersResult => {
    // 页面写入经过 Config schema 校验，但 schema 挡不住"语义上挂不起来"的值
    // （比如没有 command 的 stdio 条目），所以这一层同样逐条过滤。
    const live = partitionServers(readServers(config.mcpServers))
    const deployment = scanDeploymentServers(ctx)
    const merged = mergeServers(live.servers, base.servers)
    const servers: Record<string, McpServerDefinition> = {}
    const problems = [...live.problems]
    for (const [name, definition] of Object.entries(merged)) {
      if (Object.hasOwn(deployment, name)) {
        problems.push(`mcp-servers: server "${name}" is already mounted by a bridge row in this profile; `
          + 'remove that row before managing it here')
        continue
      }
      servers[name] = definition
    }
    return { servers, problems }
  }

  // 写入与重新挂载都串到同一条 promise 链上，因此两次设置提交不可能交错执行各自
  // 的 remove/create 交换。
  let queue: Promise<void> = Promise.resolve()
  const converge = (): void => {
    queue = queue.then(async () => {
      const { servers, problems } = source()
      for (const problem of problems) report(problem)
      // reconcile 只等待子插件的创建/销毁，不等待它们连上 MCP 服务；bridge 的启动
      // 快慢因此不会进入配置写入所等待的 loader.await()。
      await reconcile(ctx, mounted, servers, report, bridge, scheduleConnections)
    }).catch((error: unknown) => {
      report(`mcp-servers: ${error instanceof Error ? error.message : String(error)}`)
    })
  }


  // ---- 设置页面的手动操作 ----
  //
  // 探测与删除不写设置表单：它们经一条同源 HTTP 路由到达（见 src/actions.ts），用每次
  // 激活随机生成的令牌证明调用方已经通过 harness 认证。
  const actionToken = randomBytes(24).toString('base64url')
  /**
   * 把令牌写回 volatile 引用。
   *
   * Loader 在 volatile 写入或组合重载后会把这个引用重置成 schema 默认值；激活时写一次，
   * 之后每次配置事件再补一次，否则保存一次服务或一次配置重载就会把令牌清空，页面上的
   * 测试/删除按钮随即失效。值真的变了才发失效通知，避免无谓的表单重读。
   */
  const publishActionToken = (): void => {
    const ref: unknown = config.actionToken
    const current: unknown = typeof ref === 'object' && ref !== null && typeof Reflect.get(ref, 'get') === 'function'
      ? (Reflect.get(ref, 'get') as () => unknown).call(ref)
      : ref
    if (current === actionToken) return
    setVolatileValue(config.actionToken, actionToken)
    announce()
  }
  publishActionToken()

  /** 找到一条服务定义及其所在的层；优先级与设置页面一致。 */
  const originOf = (name: string): ServerOrigin | undefined => {
    const deployment = scanDeployment(ctx)
    const entry = deployment.entries.get(name)
    if (entry !== undefined) {
      return { source: 'deployment', definition: deployment.servers[name], entry }
    }
    const own = readServers(config.mcpServers)[name]
    if (own !== undefined) return { source: 'own', definition: own, entry: undefined }
    const file = readConfigFile(resolveConfigPath(config.path)).servers[name]
    if (file !== undefined) return { source: 'file', definition: file, entry: undefined }
    const legacy = readServers(config.servers)[name]
    if (legacy !== undefined) return { source: 'legacy', definition: legacy, entry: undefined }
    return undefined
  }

  /** 真实探测一次；不注册工具、不占名称空间，也不碰正在运行的实例。 */
  const testServer = async (name: string): Promise<McpTestResult> => {
    const origin = originOf(name)
    if (origin === undefined) return { ok: false, stage: 'connect', message: `unknown MCP server "${name}"` }
    if (origin.definition === undefined) {
      return { ok: false, stage: 'connect', message: 'the stored configuration cannot be read' }
    }
    const probe = await bridge.probe()
    if (probe === undefined) {
      return {
        ok: false,
        stage: 'connect',
        message: `manual tests need ${MCP_CLIENT_PACKAGE} 0.2.2 or newer`,
      }
    }
    try {
      // 直接调用 bridge 绕过了它的 Config schema，`closeTimeoutMs` 在这里补上默认值。
      const probeConfig = { ...toMcpClientConfig(name, origin.definition), closeTimeoutMs: 5000 }
      return probeResultOf(await probe(ctx, probeConfig, { timeoutMs: 20_000 }))
    } catch (error: unknown) {
      return { ok: false, stage: 'connect', message: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 删除一条部署插入的 bridge 行：改写它所在的补丁文件，并让运行时立刻停掉它。 */
  const removeDeployment = async (entry: Entry, name: string): Promise<McpDeleteResult> => {
    const profile = ctx.get('profileContext') as { patchPath?: string; home?: string } | undefined
    // 部署按 bundle 层 → profile 补丁 → home 补丁 → 启动 overlay 组合；后两者归用户所有。
    const candidates: string[] = []
    if (profile?.patchPath !== undefined && profile.patchPath !== '') candidates.push(profile.patchPath)
    if (profile?.home !== undefined && profile.home !== '') {
      const homePatch = join(profile.home, HOME_PATCH_FILENAME)
      if (!candidates.includes(homePatch)) candidates.push(homePatch)
    }
    if (candidates.length === 0) {
      return { ok: false, message: 'this deployment exposes no patch file to edit' }
    }

    const edited: string[] = []
    for (const path of candidates) {
      let source: string
      try {
        source = await readFile(path, 'utf8')
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        return { ok: false, message: `cannot read ${path}: ${error instanceof Error ? error.message : String(error)}` }
      }
      let outcome: { text: string; removed: boolean }
      try {
        outcome = removeInsertedRow(source, entry.options.id, MCP_CLIENT_PACKAGE)
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error)
        return { ok: false, message: `${path} is not a valid patch document: ${detail}` }
      }
      if (!outcome.removed) continue
      try {
        await writeTextAtomic(path, outcome.text)
      } catch (error: unknown) {
        return { ok: false, message: `cannot write ${path}: ${error instanceof Error ? error.message : String(error)}` }
      }
      edited.push(path)
    }

    if (edited.length === 0) {
      return {
        ok: false,
        message: `"${name}" is not inserted by a profile or home patch; a bundle layer, cordis.yml, or a launch overlay owns it — `
          + 'disable that bundle in Settings → Plugins instead',
      }
    }

    // 有 HMR 时文件监听会重载组合；没有时直接从运行时树移除，避免必须重启才停。
    const live = ctx.get('hmr') !== undefined
    if (!live) {
      try {
        entry.parent.remove(entry.options.id)
      } catch {
        // 行已经不在树里（并发重载）时不需要再做什么。
      }
    }
    return { ok: true, restart: !live }
  }

  /** 删除 `mcp.json` 里的一条服务。 */
  const removeFile = async (name: string): Promise<McpDeleteResult> => {
    const path = resolveConfigPath(config.path)
    let source: string
    try {
      source = await readFile(path, 'utf8')
    } catch (error: unknown) {
      return { ok: false, message: `cannot read ${path}: ${error instanceof Error ? error.message : String(error)}` }
    }
    let outcome: { text: string; removed: boolean }
    try {
      outcome = removeJsonServer(source, name)
    } catch (error: unknown) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
    if (!outcome.removed) return { ok: false, message: `"${name}" is not stored in ${path}` }
    try {
      await writeTextAtomic(path, outcome.text)
    } catch (error: unknown) {
      return { ok: false, message: `cannot write ${path}: ${error instanceof Error ? error.message : String(error)}` }
    }
    // 重新读基础层并收敛：这一条随之下线。
    base = resolveBaseServers(config)
    for (const problem of base.problems) report(problem)
    publishComposed()
    converge()
    return { ok: true, restart: false }
  }

  /** 删除 0.1.x 遗留 `servers` 层里的一条；它属于本插件条目自己的配置。 */
  const removeLegacy = async (name: string): Promise<McpDeleteResult> => {
    const editor = ctx.get('configEditor') as ConfigEditorLike | undefined
    const entry = ctx.fiber.entry
    if (editor === undefined || entry === undefined) {
      return { ok: false, message: 'this deployment cannot edit the legacy servers layer' }
    }
    try {
      await editor.edit(entry, (current) => {
        const servers = current.servers
        if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) return current
        if (!Object.hasOwn(servers, name)) return current
        const next = { ...servers as Record<string, unknown> }
        delete next[name]
        if (Object.keys(next).length === 0) {
          const rest = { ...current }
          delete rest.servers
          return rest
        }
        return { ...current, servers: next }
      })
    } catch (error: unknown) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
    return { ok: true, restart: false }
  }

  /** 按服务所在的层删除它；`own` 行走设置表单，因此这里不再重复实现。 */
  const removeServer = async (name: string): Promise<McpDeleteResult> => {
    const origin = originOf(name)
    if (origin === undefined) return { ok: false, message: `unknown MCP server "${name}"` }
    switch (origin.source) {
      case 'deployment':
        return origin.entry === undefined
          ? { ok: false, message: `"${name}" has no profile patch row` }
          : removeDeployment(origin.entry, name)
      case 'file':
        return removeFile(name)
      case 'legacy':
        return removeLegacy(name)
      case 'own':
        return { ok: false, message: 'this server is stored in the settings form; delete it from the page' }
    }
  }

  // 一次只跑一个操作：探测会拉起子进程，删除会改文件，并发没有好处。
  let actionQueue: Promise<unknown> = Promise.resolve()
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = actionQueue.then(task, task)
    actionQueue = run.then(() => undefined, () => undefined)
    return run
  }
  const actions: McpActionHandler = {
    token: () => actionToken,
    test: name => enqueue(() => testServer(name)),
    remove: name => enqueue(() => removeServer(name)),
  }
  ctx.inject(['webServer'], (child) => { registerActionRoute(child, actions) })

  // 只改 volatile 字段的配置写入由 Loader 就地提交进上面这份 config 的
  // `mcpServers` 引用，然后只向拥有它的 fiber 分发这个事件。事件到达时引用已经是
  // 新值，所以这里只需重新收敛：投影没变的子插件保持不动（核心不变式）。
  ctx.on('loader/volatile-update', () => {
    // Loader 会把 volatile 引用重写成 schema 默认值（投影层不在原始配置里），所以先补投影。
    publishActionToken()
    publishComposed()
    converge()
  })
  // 组合树被重写（profile patch / cordis.yml 热更新）时，部署插入的行可能变化。
  ctx.on('loader/config-update', () => {
    publishActionToken()
    publishComposed()
    scheduleConnections()
  })

  // 我们有自己的 MCP 设置页面，关掉按 schema 自动生成的表单。settings 服务缺席时
  // 这段依赖保持 pending，插件本身照常工作。
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  converge()
  await queue
  publishActionToken()
  publishConnections()
}
