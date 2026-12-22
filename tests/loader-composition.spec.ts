/**
 * 真实组合覆盖：把一个仅供测试的 cordis.yml 通过真正的 Cordis Loader 启动，挂载本
 * 插件；随后断言的是持久可见的结果——每个启用的服务各挂出一条 bridge 条目且收到确切
 * 配置、停用的服务什么都不挂、被挂载的行只进入 Loader 的内存根树（绝不写进引导用的
 * 文件），以及卸载插件时移除它创建过的每一行（HMR 安全性）。
 *
 * 0.2.x 起 `mcpServers` 是 volatile 配置层：这里的核心用例用真实 Loader 的
 * `Entry.update()` 只改这一层，证明热更新不会重挂插件、未改动的服务行保持不动。
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import * as McpServers from '../src/index.ts'
import type { ComposedServers, McpConnectionView } from '../src/servers.ts'
import { ACTION_PATH } from '../src/actions.ts'
import { fakeRequest, fakeResponse } from './support/http-stub.ts'

const PLUGIN = '@mosaicaccount/dsh-mcp-rack'
const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'

/** 收集到的一条日志：Loader 与插件都通过同一个 logger 服务报告。 */
interface CapturedLog {
  type: string
  args: unknown[]
}

let root: string | undefined
let home: string | undefined
let context: Context | undefined

// 插件还会读取 <harness home>/mcp.json，所以这里必须把 DSH_HOME 指到一个空目录：
// 否则跑测试的这台机器上真实的用户配置会混进组合结果，断言随环境而变。
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsh-mcp-rack-home-'))
  vi.stubEnv('DSH_HOME', home)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await context?.fiber.dispose()
  context = undefined
  for (const dir of [root, home]) {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
  root = undefined
  home = undefined
})

/** 当前 Loader store 里存在的条目名（根树加上各子树）。 */
function entryNames(ctx: Context): string[] {
  return [...ctx.loader.entries()].map(entry => entry.options.name)
}

/** 找到组合里挂载本插件的条目，也就是那条 Loader 条目。 */
function pluginEntry(ctx: Context): Entry {
  const entry = [...ctx.loader.entries()].find(candidate => candidate.options.name === PLUGIN)
  if (entry === undefined) throw new Error('the composition did not mount the registry')
  return entry
}

/** 一份运行中的 bridge 子插件实例，由替身的 apply 记录。 */
interface BridgeInstance {
  config: { serverName: string }
  disposed: boolean
}

/**
 * bridge 替身的一份连接状态单元格，形状与真实 `McpClientHost` 交出的状态句柄一致：
 * 可读当前值、订阅变化，并记录订阅者数量供测试等待。
 */
class FakeStatusCell {
  private value: unknown
  private readonly listeners = new Set<(next: unknown) => void>()

  constructor(initial: unknown) {
    this.value = initial
  }

  current(): unknown {
    return this.value
  }

  onChange(callback: (next: unknown) => void): () => void {
    this.listeners.add(callback)
    return () => { this.listeners.delete(callback) }
  }

  update(next: unknown): void {
    this.value = next
    for (const listener of [...this.listeners]) listener(next)
  }

  /** 当前订阅者数量：本插件只在页面需要展示状态时才订阅。 */
  get watchers(): number {
    return this.listeners.size
  }
}

/** 读取当前激活期的一次性动作令牌。 */
function actionToken(ctx: Context): string {
  const config = pluginEntry(ctx).fiber?.effectiveConfig as
    | { actionToken?: { get(): string } }
    | undefined
  return config?.actionToken?.get() ?? ''
}

/** 直接把动作令牌引用改成一个值，模拟 Loader 重置 volatile 引用。 */
function writeActionToken(ctx: Context, value: string): void {
  const config = pluginEntry(ctx).fiber?.effectiveConfig as { actionToken?: object } | undefined
  const ref = config?.actionToken as Record<symbol, unknown> | undefined
  const write = ref?.[Symbol.for('cosmokit.volatile.write')]
  if (typeof write !== 'function') throw new Error('actionToken is not a volatile reference')
  ;(write as (next: unknown) => void).call(ref, value)
}

/** 从注册好的 webServer 替身里取出动作路由。 */
function actionRoute(ctx: Context): (req: never, res: never) => void | Promise<void> {
  const route = (ctx.get('webServer') as FakeWebServer).routes.get(ACTION_PATH)
  if (route === undefined) throw new Error('the action route is not registered')
  return route as (req: never, res: never) => void | Promise<void>
}

/** 读取插件发布给设置页面的连接状态投影。 */
function connections(ctx: Context): Record<string, McpConnectionView> {
  const config = pluginEntry(ctx).fiber?.effectiveConfig as
    | { connections?: { get(): Record<string, McpConnectionView> } }
    | undefined
  return config?.connections?.get() ?? {}
}

/** 读取插件发布给设置页面的只读投影（解析后的配置带 volatile 引用）。 */
function composedServers(ctx: Context): ComposedServers {
  const config = pluginEntry(ctx).fiber?.effectiveConfig as
    | { composedServers?: { get(): ComposedServers } }
    | undefined
  const ref = config?.composedServers
  if (ref === undefined) throw new Error('the resolved config carries no composedServers projection')
  return ref.get()
}

/** 当前活着的实例，按服务名索引。 */
function liveInstances(instances: BridgeInstance[]): Map<string, BridgeInstance> {
  return new Map(instances
    .filter(instance => !instance.disposed)
    .map(instance => [instance.config.serverName, instance]))
}

/**
 * 等条件成立。插件的收敛跑在自己的串行队列上，不是 Loader 的 task，所以不能用
 * `loader.await()` 等它。
 * @param condition - 轮询条件。
 */
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the registry to converge')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** 只记录路由的 webServer 替身：动作路由通过它注册。 */
class FakeWebServer extends Service {
  readonly routes = new Map<string, (req: unknown, res: unknown) => void | Promise<void>>()

  constructor(serviceCtx: Context) { super(serviceCtx, 'webServer') }

  register(route: { path: string; handler: (req: never, res: never) => void | Promise<void> }): () => void {
    this.routes.set(route.path, route.handler as (req: unknown, res: unknown) => void | Promise<void>)
    return () => { this.routes.delete(route.path) }
  }
}

/** 只提供 `patchPath` 的 profileContext 替身。 */
class FakeProfile extends Service {
  patchPath = ''
  home = ''

  constructor(serviceCtx: Context) { super(serviceCtx, 'profileContext') }
}

/**
 * 启动一份单行组合，其中 bridge 包解析为一个记录用的替身，这样测试就能观察到插件
 * 创建了哪些 bridge 子插件，而不必真的拉起一个 MCP 服务。
 * @param composition - 要启动的 cordis.yml 文档。
 * @param mountExtra - 在插件行加载之前挂载额外插件的钩子（用于提供替身服务）。
 * @returns 启动后的上下文、替身收到的每一份 bridge 配置、实例记录，以及期间的全部日志。
 */
async function loadComposition(
  composition: string,
  mountExtra?: (ctx: Context) => Promise<void>,
  options: {
    /** `McpClientHost.probe()` 的替身。 */
    probe?: (config: unknown, options?: unknown) => Promise<unknown>
    /** `McpClientHost.mount()` 返回的 `ready`；默认解析为状态单元格。 */
    ready?: (cell: FakeStatusCell) => Promise<unknown>
    /** `McpClientHost.validate()` 的替身；默认原样返回输入。 */
    validate?: (input: unknown, path: readonly string[]) => unknown
  } = {},
): Promise<{
  ctx: Context
  mounted: unknown[]
  instances: BridgeInstance[]
  statuses: Map<string, FakeStatusCell>
  logs: CapturedLog[]
}> {
  root = await mkdtemp(join(tmpdir(), 'dsh-mcp-rack-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, composition)
  const mounted: unknown[] = []
  const instances: BridgeInstance[] = []
  const statuses = new Map<string, FakeStatusCell>()
  class FakeHost {
    validate(input: unknown, path: readonly string[]): unknown {
      return options.validate?.(input, path) ?? input
    }

    mount(config: unknown): { ready: Promise<unknown>; dispose: () => Promise<unknown> } {
      mounted.push(config)
      const instance: BridgeInstance = { config: config as { serverName: string }, disposed: false }
      instances.push(instance)
      const cell = new FakeStatusCell({ state: 'connecting', attempt: 0 })
      statuses.set(instance.config.serverName, cell)
      return {
        ready: options.ready === undefined
          ? Promise.resolve(cell)
          : Promise.resolve().then(() => options.ready!(cell)),
        dispose: async () => {
          if (instance.disposed) return
          instance.disposed = true
          statuses.delete(instance.config.serverName)
        },
      }
    }

    probe(config: unknown, probeOptions?: unknown): Promise<unknown> {
      if (options.probe === undefined) {
        return Promise.resolve({ ok: false, stage: 'connect', message: 'probe is unavailable in this test' })
      }
      return options.probe(config, probeOptions)
    }
  }
  const bridge: Record<string, unknown> = {
    name: 'mcp-client',
    // 插件必须复用已经提供的 mcpClientHost 服务。真机上再 new 一个会撞服务名，
    // 所以故意让构造失败，防止以后又改回从 bridge 模块创建主机。
    McpClientHost: class {
      constructor() {
        throw new Error('the plugin must use the provided mcpClientHost service')
      }
    },
    // 部署里直接写出的 mcp-client 行仍由 Loader 调 apply() 启动。
    apply: (bridgeCtx: Context, pluginConfig: unknown) => {
      mounted.push(pluginConfig)
      const instance: BridgeInstance = { config: pluginConfig as { serverName: string }, disposed: false }
      instances.push(instance)
      const cell = new FakeStatusCell({ state: 'connecting', attempt: 0 })
      statuses.set(instance.config.serverName, cell)
      bridgeCtx.effect(() => () => {
        instance.disposed = true
        statuses.delete(instance.config.serverName)
      })
    },
  }
  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  context.provide('mcpClientHost', new FakeHost())
  // 先装日志出口再挂插件，才能连激活期的报告一起看到。
  const logs: CapturedLog[] = []
  context.logger.exporter({
    export: (message) => { logs.push({ type: message.type, args: message.args }) },
    levels: { default: 3 },
  })
  await context.plugin(Loader)
  if (mountExtra !== undefined) await mountExtra(context)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    [PLUGIN, McpServers],
    [MCP_CLIENT, bridge],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  return { ctx: context, mounted, instances, statuses, logs }
}

/** 所有用例的起始组合：两个启用的服务，外加一个停用的。 */
const COMPOSITION = [
  `- name: '${PLUGIN}'`,
  '  config:',
  '    mcpServers:',
  '      alpha:',
  '        command: alpha-server',
  '        args:',
  '          - --stdio',
  '        env:',
  '          ALPHA_TOKEN: secret',
  '      beta:',
  '        url: http://127.0.0.1:9/mcp',
  '        headers:',
  '          Authorization: Bearer token',
  '      off:',
  '        command: never-started',
  '        enabled: false',
  '',
].join('\n')

describe('真实 Loader 组合', () => {
  it('每个启用的服务实例化一份 bridge 子插件，且携带投影后的配置', async () => {
    const { ctx, mounted, instances } = await loadComposition(COMPOSITION)

    expect(mounted).toHaveLength(2)
    expect(liveInstances(instances).size).toBe(2)
    // bridge 是子插件而不是 Loader 行：它不出现在 Loader 树里。
    expect(entryNames(ctx)).not.toContain(MCP_CLIENT)
    expect(mounted).toEqual([
      {
        transport: 'stdio',
        serverName: 'alpha',
        command: 'alpha-server',
        args: ['--stdio'],
        env: { ALPHA_TOKEN: 'secret' },
        cwd: '',
        failOnStartupError: false,
      },
      {
        transport: 'streamable-http',
        serverName: 'beta',
        url: 'http://127.0.0.1:9/mcp',
        headers: { Authorization: 'Bearer token' },
        failOnStartupError: false,
      },
    ])
    // 停用的服务保留配置，但不挂载任何东西。
    expect(mounted).not.toContainEqual(expect.objectContaining({ serverName: 'off' }))
    // 组合激活的每一行都有活着的 fiber。
    expect([...ctx.loader.entries()].filter(entry => !entry.disabled && entry.fiber === undefined)).toEqual([])
  })

  it('绝不把运行期创建的子插件写回引导用的组合文件', async () => {
    const { ctx } = await loadComposition(COMPOSITION)
    const configPath = join(root!, 'cordis.yml')
    const before = await readFile(configPath, 'utf8')

    await pluginEntry(ctx).fiber!.dispose()

    expect(await readFile(configPath, 'utf8')).toBe(before)
  })

  it('插件卸载时停掉它创建过的每一份子插件', async () => {
    const { ctx, instances } = await loadComposition(COMPOSITION)
    expect(instances).toHaveLength(2)
    expect(instances.every(instance => !instance.disposed)).toBe(true)

    await pluginEntry(ctx).fiber!.dispose()

    expect(instances.every(instance => instance.disposed)).toBe(true)
    expect(entryNames(ctx)).not.toContain(MCP_CLIENT)
  })

  it('组合里没有声明任何服务时不创建任何实例', async () => {
    const { ctx, mounted, instances } = await loadComposition(`- name: '${PLUGIN}'\n`)
    expect(mounted).toEqual([])
    expect(instances).toEqual([])
    expect(entryNames(ctx)).not.toContain(MCP_CLIENT)
  })

  // 行为在 issue #2 修复后改变：坏条目只报告并跳过，不再让整棵插件树加载失败。
  // 更完整的容错用例见 tests/config-resilience.spec.ts。
  it('组合配置里的坏条目被跳过，插件照常激活', async () => {
    const { ctx, mounted } = await loadComposition([
      `- name: '${PLUGIN}'`,
      '  config:',
      '    mcpServers:',
      '      bad name:',
      '        command: x',
      '      good:',
      '        command: good-server',
      '',
    ].join('\n'))

    expect(mounted).toEqual([expect.objectContaining({ serverName: 'good', command: 'good-server' })])
    expect(pluginEntry(ctx).fiber?.state).toBe(2)
  })

  // 0.1.x 用户的 settings.yaml 段会被 harness 导入 `servers` 字段：它必须仍然生效，
  // 但可写层（设置页面）只认 `mcpServers`，所以非空时要提示迁移。
  it('遗留 servers 层参与生效清单，被 mcpServers 同名条目覆盖，并提示迁移一次', async () => {
    const { ctx, mounted, logs } = await loadComposition([
      `- name: '${PLUGIN}'`,
      '  config:',
      '    servers:',
      '      legacy-only:',
      '        command: legacy-server',
      '      shared:',
      '        command: from-legacy',
      '    mcpServers:',
      '      shared:',
      '        command: from-live',
      '',
    ].join('\n'))

    expect(mounted).toEqual([
      expect.objectContaining({ serverName: 'legacy-only', command: 'legacy-server' }),
      expect.objectContaining({ serverName: 'shared', command: 'from-live' }),
    ])
    expect(pluginEntry(ctx).fiber?.state).toBe(2)

    const warnings = logs.filter(message => message.type === 'warn'
      && String(message.args[0]).includes('legacy "servers" config layer'))
    expect(warnings).toHaveLength(1)
  })

  // 设置命名空间就是本条目 Config，浏览器另有我们的 MCP 页面；因此必须关掉按 schema
  // 自动生成的表单，否则设置里会出现两份 MCP 配置入口。卸载时那个决定要撤回。
  it('settings 服务在时关掉自动生成的配置表单，并在卸载时撤回', async () => {
    interface ConfigureCall {
      presentation: { auto?: boolean }
      owner: unknown
      disposed: boolean
    }
    const calls: ConfigureCall[] = []
    class FakeSettings extends Service {
      constructor(serviceCtx: Context) { super(serviceCtx, 'settings') }
      configure(presentation: { auto?: boolean }, owner?: unknown): () => void {
        const call: ConfigureCall = { presentation, owner, disposed: false }
        calls.push(call)
        return () => { call.disposed = true }
      }
    }

    const { ctx } = await loadComposition(`- name: '${PLUGIN}'\n`, async (loaderCtx) => {
      await loaderCtx.plugin(FakeSettings)
    })

    await until(() => calls.length === 1)
    const pluginFiber = pluginEntry(ctx).fiber
    expect(calls[0]?.presentation).toEqual({ auto: false })
    // cordis 4.1 通过 traceable 投影暴露 fiber，身份比较会落到代理对象上；uid 才是
    // 同一份插件实例的稳定标识。
    expect((calls[0]?.owner as { uid?: number | null } | undefined)?.uid).toBe(pluginFiber?.uid)

    await pluginFiber!.dispose()
    expect(calls[0]?.disposed).toBe(true)
  })
})

describe('0.2.x volatile 热更新', () => {
  it('只改 mcpServers：未改动的服务保持运行，新增服务启动、被删服务停止', async () => {
    const { ctx, mounted, instances } = await loadComposition(COMPOSITION)
    const entry = pluginEntry(ctx)
    const alpha = liveInstances(instances).get('alpha')!
    const beta = liveInstances(instances).get('beta')!
    expect([...liveInstances(instances).keys()].sort()).toEqual(['alpha', 'beta'])
    expect(mounted).toHaveLength(2)

    // 只走 volatile 通道：alpha 原样保留、beta 删除、gamma 新增（off 仍然停用）。
    await entry.update({
      config: {
        mcpServers: {
          alpha: {
            command: 'alpha-server',
            args: ['--stdio'],
            env: { ALPHA_TOKEN: 'secret' },
          },
          gamma: { url: 'http://127.0.0.1:9/gamma' },
          off: { command: 'never-started', enabled: false },
        },
      },
    }, false, true)

    await until(() => liveInstances(instances).has('gamma') && beta.disposed)

    // 核心不变式：没改动的 alpha 还是同一份实例，连同它已经发现的工具继续运行。
    expect(liveInstances(instances).get('alpha')).toBe(alpha)
    expect(alpha.disposed).toBe(false)
    expect(beta.disposed).toBe(true)

    // 因此 bridge 替身只多收到新增 gamma 的一份配置；alpha 没有被重新 apply。
    expect(mounted).toHaveLength(3)
    expect(mounted[2]).toEqual({
      transport: 'streamable-http',
      serverName: 'gamma',
      url: 'http://127.0.0.1:9/gamma',
      headers: {},
      failOnStartupError: false,
    })

    // 插件没有被重挂，停用的服务依旧不创建。
    expect(entry.fiber?.state).toBe(2)
    expect([...liveInstances(instances).keys()].sort()).toEqual(['alpha', 'gamma'])
  })

  it('热更新改掉某个服务的配置时只重启那一份实例', async () => {
    const { ctx, mounted, instances } = await loadComposition(COMPOSITION)
    const entry = pluginEntry(ctx)
    const alpha = liveInstances(instances).get('alpha')!
    const beta = liveInstances(instances).get('beta')!

    await entry.update({
      config: {
        mcpServers: {
          alpha: { command: 'alpha-server', args: ['--stdio', '--verbose'] },
          beta: {
            url: 'http://127.0.0.1:9/mcp',
            headers: { Authorization: 'Bearer token' },
          },
        },
      },
    }, false, true)

    await until(() => mounted.length === 3 && alpha.disposed)

    // alpha 的旧实例被拆掉、新配置另起一份；beta 完全没被碰。
    expect(mounted[2]).toEqual(expect.objectContaining({ serverName: 'alpha' }))
    expect(liveInstances(instances).get('alpha')).not.toBe(alpha)
    expect(liveInstances(instances).get('beta')).toBe(beta)
    expect(beta.disposed).toBe(false)
    expect(entry.fiber?.state).toBe(2)
  })

  // 这是本次升级修掉的运行时 bug：bridge 的 apply() 会阻塞到自己连上 MCP 服务为止。
  // 若把它挂成 Loader 条目，一次设置写入会等 loader.await() 追到它，一个"能启动但一直
  // 不说话"的服务命令会让保存永远停在"保存中"。子插件不在 Loader 树里，因此收敛只
  // 等待实例创建，不等待连接完成。
  it('一个连不上的服务不会拖住收敛：实例照常创建，插件照常激活', async () => {
    const { ctx, instances } = await loadComposition([
      `- name: '${PLUGIN}'`,
      '  config:',
      '    mcpServers:',
      '      silent:',
      '        command: never-answers',
      '',
    ].join('\n'))

    expect(pluginEntry(ctx).fiber?.state).toBe(2)
    expect(liveInstances(instances).get('silent')).toBeDefined()
    // Loader 树里没有它的条目，所以下一次配置写入不会在 loader.await() 上等它。
    expect(entryNames(ctx)).not.toContain(MCP_CLIENT)
  })
})

describe('profile 里已经配好的 MCP 服务', () => {
  // 这是升级反馈里的核心诉求：profile 补丁里直接插入的 bridge 行不归本插件所有，但它们
  // 确实在跑；页面必须把它们列出来（只读），不能凭空消失。
  it('部署插入的 bridge 行被扫描进只读投影，同时在跑', async () => {
    const { ctx, instances } = await loadComposition([
      `- name: '${MCP_CLIENT}'`,
      '  config:',
      '    serverName: showdoc',
      '    transport: streamable-http',
      '    url: https://showdoc.invalid/mcp',
      `- name: '${PLUGIN}'`,
      '  config:',
      '    mcpServers:',
      '      alpha:',
      '        command: alpha-server',
      '',
    ].join('\n'))

    await until(() => Object.hasOwn(composedServers(ctx).deployment, 'showdoc'))

    const projection = composedServers(ctx)
    expect(projection.deployment).toEqual({
      showdoc: {
        enabled: true,
        transport: 'streamable-http',
        url: 'https://showdoc.invalid/mcp',
        headers: {},
      },
    })
    // 本插件自己的服务照常挂载；部署行那一份没有被重复挂载。
    expect([...liveInstances(instances).keys()].sort()).toEqual(['alpha', 'showdoc'])
  })

  it('同名时部署行优先：本插件的条目被跳过并报告，不产生两份实例', async () => {
    const { ctx, instances, logs } = await loadComposition([
      `- name: '${MCP_CLIENT}'`,
      '  config:',
      '    serverName: showdoc',
      '    transport: streamable-http',
      '    url: https://showdoc.invalid/mcp',
      `- name: '${PLUGIN}'`,
      '  config:',
      '    mcpServers:',
      '      showdoc:',
      '        url: https://other.invalid/mcp',
      '',
    ].join('\n'))

    await until(() => logs.some(message => message.type === 'error'
      && String(message.args[0]).includes('already mounted by a bridge row')))

    expect([...liveInstances(instances).keys()]).toEqual(['showdoc'])
    expect(composedServers(ctx).deployment.showdoc?.url).toBe('https://showdoc.invalid/mcp')
  })
})

/** 只为让状态变化走进 `settings/document-updated` 发布路径的最小 settings 服务。 */
class StatusSettings extends Service {
  constructor(serviceCtx: Context) { super(serviceCtx, 'settings') }
  configure(_presentation: { auto?: boolean }, _owner?: unknown): () => void {
    return () => {}
  }
}

describe('连接状态投影', () => {
  it('跟随 bridge 的状态单元格：连接中 → 已连接（含工具数量）', async () => {
    const { ctx, statuses } = await loadComposition(COMPOSITION)

    await until(() => statuses.get('alpha') !== undefined && statuses.get('alpha')!.watchers === 1)
    await until(() => connections(ctx).alpha?.state === 'connecting')

    statuses.get('alpha')!.update({ state: 'connected', toolCount: 3, connectedAt: 1700000000000 })
    await until(() => connections(ctx).alpha?.state === 'connected')

    expect(connections(ctx).alpha).toEqual({
      state: 'connected',
      toolCount: 3,
      connectedAt: 1700000000000,
    })
    // 停用的服务没有挂载，也就没有连接状态。
    expect(connections(ctx).off).toBeUndefined()
  })

  it('重连与失败状态原样投影到页面', async () => {
    const { ctx, statuses } = await loadComposition(COMPOSITION)
    await until(() => statuses.get('beta') !== undefined && statuses.get('beta')!.watchers === 1)

    statuses.get('beta')!.update({
      state: 'reconnecting',
      attempt: 2,
      maxAttempts: 10,
      nextRetryAtMs: 1700000001000,
      lastError: 'ECONNREFUSED',
    })
    await until(() => connections(ctx).beta?.state === 'reconnecting')
    expect(connections(ctx).beta).toEqual({
      state: 'reconnecting',
      attempt: 2,
      maxAttempts: 10,
      nextRetryAtMs: 1700000001000,
      lastError: 'ECONNREFUSED',
    })

    statuses.get('beta')!.update({ state: 'failed', reason: 'gave-up', lastError: 'ECONNREFUSED' })
    await until(() => connections(ctx).beta?.state === 'failed')
    expect(connections(ctx).beta).toEqual({
      state: 'failed',
      reason: 'gave-up',
      lastError: 'ECONNREFUSED',
    })
  })

  it('状态句柄不可用时退回启动结果', async () => {
    const { ctx } = await loadComposition(COMPOSITION, undefined, { ready: async () => undefined })

    await until(() => connections(ctx).alpha?.state === 'connected')
    expect(connections(ctx).alpha).toEqual({ state: 'connected' })
    expect(connections(ctx).beta).toEqual({ state: 'connected' })
    // 停用的服务不会凭空出现状态。
    expect(connections(ctx).off).toBeUndefined()
  })

  it('状态变化补发 settings/document-updated，让浏览器重读表单', async () => {
    const events: Array<[string, number]> = []
    const { ctx, statuses } = await loadComposition([
      `- name: '${PLUGIN}'`,
      '  config:',
      '    mcpServers:',
      '      alpha:',
      '        command: alpha-server',
      '',
    ].join('\n'), async (loaderCtx) => {
      await loaderCtx.plugin(StatusSettings)
    })

    ctx.on('settings/document-updated', (ns: string, revision: number) => { events.push([ns, revision]) })
    await until(() => statuses.get('alpha') !== undefined && statuses.get('alpha')!.watchers === 1)

    statuses.get('alpha')!.update({ state: 'connected', toolCount: 1, connectedAt: 1700000000000 })
    await until(() => events.length > 0)

    // 设置命名空间就是条目在 profile 补丁里的行 id（组合里没写 id 时由 Loader 生成）。
    expect(events[0]?.[0]).toBe(pluginEntry(ctx).options.id)
    expect(events[0]?.[1]).toBeGreaterThan(0)
  })

  it('部署插入的 bridge 行不由本插件猜连接状态', async () => {
    const { ctx } = await loadComposition([
      `- name: '${MCP_CLIENT}'`,
      '  config:',
      '    serverName: showdoc',
      '    transport: streamable-http',
      '    url: https://showdoc.invalid/mcp',
      `- name: '${PLUGIN}'`,
      '  config:',
      '    mcpServers:',
      '      alpha:',
      '        command: alpha-server',
      '',
    ].join('\n'))

    await until(() => connections(ctx).alpha?.state === 'connecting')
    expect(connections(ctx).showdoc).toBeUndefined()
  })
})

describe('手动操作路由', () => {
  it('真实探测一次，返回值与工具数量，不触碰运行中的实例', async () => {
    const probe = vi.fn(async () => ({
      ok: true,
      serverInfo: { name: 'showdoc', version: '1.2.3' },
      toolNames: ['a', 'b'],
      truncated: false,
      durationMs: 12,
      closeConfirmed: true,
    }))
    const validate = vi.fn((input: unknown) => ({ ...(input as Record<string, unknown>), closeTimeoutMs: 5000 }))
    const { ctx } = await loadComposition([
      '- id: showdoc',
      `  name: '${MCP_CLIENT}'`,
      '  config:',
      '    serverName: showdoc',
      '    transport: streamable-http',
      '    url: https://showdoc.invalid/mcp',
      `- name: '${PLUGIN}'`,
      '  config:',
      '    mcpServers:',
      '      alpha:',
      '        command: alpha-server',
      '',
    ].join('\n'), async (loaderCtx) => {
      await loaderCtx.plugin(FakeWebServer)
    }, { probe, validate })

    await until(() => (ctx.get('webServer') as FakeWebServer).routes.has(ACTION_PATH))
    const { res, read } = fakeResponse()
    await actionRoute(ctx)(
      fakeRequest(JSON.stringify({ action: 'test', name: 'showdoc', token: actionToken(ctx) })) as never,
      res as never,
    )

    expect(read()).toEqual({
      status: 200,
      body: {
        ok: true,
        action: 'test',
        test: {
          ok: true,
          toolCount: 2,
          truncated: false,
          serverName: 'showdoc',
          serverVersion: '1.2.3',
          durationMs: 12,
        },
      },
    })
    expect(probe).toHaveBeenCalledTimes(1)
    // 探测先经 host.validate 补全配置，再用那份配置调用 host.probe。
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({
      serverName: 'showdoc',
      transport: 'streamable-http',
      url: 'https://showdoc.invalid/mcp',
    }), ['mcpServers', 'showdoc'])
    expect(probe.mock.calls[0]?.[0]).toMatchObject({
      serverName: 'showdoc',
      transport: 'streamable-http',
      url: 'https://showdoc.invalid/mcp',
      closeTimeoutMs: 5000,
    })
    expect(probe.mock.calls[0]?.[1]).toEqual({ timeoutMs: 20_000 })
  })

  it('令牌不对时拒绝请求，也不触发探测', async () => {
    const probe = vi.fn(async () => ({ ok: true, toolNames: [], truncated: false }))
    const { ctx } = await loadComposition(`- name: '${PLUGIN}'\n`, async (loaderCtx) => {
      await loaderCtx.plugin(FakeWebServer)
    }, { probe })

    await until(() => (ctx.get('webServer') as FakeWebServer).routes.has(ACTION_PATH))
    const { res, read } = fakeResponse()
    await actionRoute(ctx)(
      fakeRequest(JSON.stringify({ action: 'test', name: 'alpha', token: 'wrong' })) as never,
      res as never,
    )
    expect(read().status).toBe(403)
    expect(probe).not.toHaveBeenCalled()
  })

  it('页面保存设置之后动作令牌仍然可用', async () => {
    const { ctx } = await loadComposition([
      `- name: '${PLUGIN}'`,
      '  config:',
      '    mcpServers:',
      '      alpha:',
      '        command: alpha-server',
      '',
    ].join('\n'), async (loaderCtx) => {
      await loaderCtx.plugin(FakeWebServer)
    })

    await until(() => (ctx.get('webServer') as FakeWebServer).routes.has(ACTION_PATH))
    const before = actionToken(ctx)
    expect(before).not.toBe('')

    // Loader 在 volatile 写入后会把引用重置成默认值；插件必须把令牌补回去。
    await pluginEntry(ctx).update({ config: { mcpServers: { beta: { command: 'beta-server' } } } }, false, true)
    await until(() => actionToken(ctx) !== '')
    expect(actionToken(ctx)).toBe(before)
  })

  it('删除部署插入的行：改写 profile 补丁并停掉实例', async () => {
    const patchPath = join(home!, 'cordis.patch.yml')
    await writeFile(patchPath, [
      '# 手写补丁层',
      '- id: keep',
      '  name: something',
      '- insert:',
      '    - id: showdoc',
      `      name: "${MCP_CLIENT}"`,
      '      config:',
      '        serverName: showdoc',
      '        transport: streamable-http',
      '        url: https://showdoc.invalid/mcp',
      '',
    ].join('\n'))

    const { ctx, instances } = await loadComposition([
      '- id: showdoc',
      `  name: '${MCP_CLIENT}'`,
      '  config:',
      '    serverName: showdoc',
      '    transport: streamable-http',
      '    url: https://showdoc.invalid/mcp',
      `- name: '${PLUGIN}'`,
      '',
    ].join('\n'), async (loaderCtx) => {
      await loaderCtx.plugin(FakeWebServer)
      await loaderCtx.plugin(FakeProfile)
    })

    await until(() => (ctx.get('webServer') as FakeWebServer).routes.has(ACTION_PATH))
    ;(ctx.get('profileContext') as FakeProfile).patchPath = patchPath
    const showdoc = liveInstances(instances).get('showdoc')!

    const { res, read } = fakeResponse()
    await actionRoute(ctx)(
      fakeRequest(JSON.stringify({ action: 'delete', name: 'showdoc', token: actionToken(ctx) })) as never,
      res as never,
    )

    expect(read()).toEqual({
      status: 200,
      body: { ok: true, action: 'delete', removal: { ok: true, restart: false } },
    })
    // 只读投影必须同步撤下这一行；否则设置页会一直显示已经删除的服务。
    expect(Object.hasOwn(composedServers(ctx).deployment, 'showdoc')).toBe(false)
    const text = await readFile(patchPath, 'utf8')
    expect(text).not.toContain('showdoc')
    expect(text).toContain('# 手写补丁层')
    expect(text).toContain('- id: keep')
    // 空的 insert 列表也一并清掉。
    expect(text).not.toContain('insert:')
    // 没有 HMR 文件监听时，运行时行也要立刻停掉。
    await until(() => showdoc.disposed)
  })

  it('组合重载把令牌引用重置后也会补回', async () => {
    const { ctx } = await loadComposition(`- name: '${PLUGIN}'\n`, async (loaderCtx) => {
      await loaderCtx.plugin(FakeWebServer)
    })
    await until(() => (ctx.get('webServer') as FakeWebServer).routes.has(ACTION_PATH))
    const before = actionToken(ctx)
    expect(before).not.toBe('')

    writeActionToken(ctx, '')
    expect(actionToken(ctx)).toBe('')
    ctx.emit('loader/config-update')
    await until(() => actionToken(ctx) === before)
  })

  it('删除 harness home 补丁里的行（例如 codegraph）', async () => {
    const homePatch = join(home!, 'cordis.patch.yml')
    await writeFile(homePatch, [
      '# home 层补丁',
      '- id: keep',
      '  name: something',
      '- insert:',
      '    - id: mcp-codegraph',
      `      name: "${MCP_CLIENT}"`,
      '      config:',
      '        serverName: codegraph',
      '        transport: stdio',
      '        command: codegraph',
      '        args: ["serve", "--mcp"]',
      '',
    ].join('\n'))

    const { ctx, instances } = await loadComposition([
      '- id: mcp-codegraph',
      `  name: '${MCP_CLIENT}'`,
      '  config:',
      '    serverName: codegraph',
      '    transport: stdio',
      '    command: codegraph',
      '    args: ["serve", "--mcp"]',
      `- name: '${PLUGIN}'`,
      '',
    ].join('\n'), async (loaderCtx) => {
      await loaderCtx.plugin(FakeWebServer)
      await loaderCtx.plugin(FakeProfile)
    })

    await until(() => (ctx.get('webServer') as FakeWebServer).routes.has(ACTION_PATH))
    // 只有 home 补丁的部署：profile 补丁没有设置。
    ;(ctx.get('profileContext') as FakeProfile).home = home!
    const codegraph = liveInstances(instances).get('codegraph')!

    const { res, read } = fakeResponse()
    await actionRoute(ctx)(
      fakeRequest(JSON.stringify({ action: 'delete', name: 'codegraph', token: actionToken(ctx) })) as never,
      res as never,
    )

    expect(read()).toEqual({
      status: 200,
      body: { ok: true, action: 'delete', removal: { ok: true, restart: false } },
    })
    expect(Object.hasOwn(composedServers(ctx).deployment, 'codegraph')).toBe(false)
    const text = await readFile(homePatch, 'utf8')
    expect(text).not.toContain('codegraph')
    expect(text).toContain('# home 层补丁')
    expect(text).toContain('- id: keep')
    await until(() => codegraph.disposed)
  })

  it('补丁文件里找不到该行时说明原因，也不停掉实例', async () => {
    const patchPath = join(home!, 'cordis.patch.yml')
    await writeFile(patchPath, '# 这里没有 codegraph\n')

    const { ctx, instances } = await loadComposition([
      '- id: codegraph',
      `  name: '${MCP_CLIENT}'`,
      '  config:',
      '    serverName: codegraph',
      '    transport: stdio',
      '    command: codegraph',
      `- name: '${PLUGIN}'`,
      '',
    ].join('\n'), async (loaderCtx) => {
      await loaderCtx.plugin(FakeWebServer)
      await loaderCtx.plugin(FakeProfile)
    })

    await until(() => (ctx.get('webServer') as FakeWebServer).routes.has(ACTION_PATH))
    ;(ctx.get('profileContext') as FakeProfile).patchPath = patchPath
    const codegraph = liveInstances(instances).get('codegraph')!

    const { res, read } = fakeResponse()
    await actionRoute(ctx)(
      fakeRequest(JSON.stringify({ action: 'delete', name: 'codegraph', token: actionToken(ctx) })) as never,
      res as never,
    )

    const body = read() as { status: number; body: { removal: { ok: boolean; message: string } } }
    expect(body.status).toBe(200)
    expect(body.body.removal.ok).toBe(false)
    expect(body.body.removal.message).toContain('bundle layer')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(codegraph.disposed).toBe(false)
  })

  it('删除 mcp.json 里的服务：改写文件并卸载实例', async () => {
    const path = join(home!, 'mcp.json')
    await writeFile(path, `${JSON.stringify({
      mcpServers: {
        fileSrv: { command: 'file-server' },
        keep: { command: 'keep-server' },
      },
    }, null, 2)}\n`)

    const { ctx, instances } = await loadComposition([
      `- name: '${PLUGIN}'`,
      '  config:',
      `    path: ${path}`,
      '',
    ].join('\n'), async (loaderCtx) => {
      await loaderCtx.plugin(FakeWebServer)
    })

    await until(() => liveInstances(instances).has('fileSrv'))
    await until(() => (ctx.get('webServer') as FakeWebServer).routes.has(ACTION_PATH))
    const fileSrv = liveInstances(instances).get('fileSrv')!

    const { res, read } = fakeResponse()
    await actionRoute(ctx)(
      fakeRequest(JSON.stringify({ action: 'delete', name: 'fileSrv', token: actionToken(ctx) })) as never,
      res as never,
    )

    expect(read()).toEqual({
      status: 200,
      body: { ok: true, action: 'delete', removal: { ok: true, restart: false } },
    })
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ mcpServers: { keep: { command: 'keep-server' } } })
    await until(() => fileSrv.disposed)
  })

  it('删除不存在的服务时返回原因，不改任何文件', async () => {
    const { ctx } = await loadComposition(`- name: '${PLUGIN}'\n`, async (loaderCtx) => {
      await loaderCtx.plugin(FakeWebServer)
    })
    await until(() => (ctx.get('webServer') as FakeWebServer).routes.has(ACTION_PATH))

    const { res, read } = fakeResponse()
    await actionRoute(ctx)(
      fakeRequest(JSON.stringify({ action: 'delete', name: 'missing', token: actionToken(ctx) })) as never,
      res as never,
    )
    expect(read()).toEqual({
      status: 200,
      body: { ok: true, action: 'delete', removal: { ok: false, message: 'unknown MCP server "missing"' } },
    })
  })
})
