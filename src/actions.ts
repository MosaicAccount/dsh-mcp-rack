/**
 * 设置页面的手动操作：一次真实探测（连接、列工具、断开），以及按来源删除一条服务配置。
 *
 * 浏览器通过一个同源 HTTP 路由触发这些操作，而不是写设置表单：它们是一次性的、不该
 * 进入 profile 补丁。路由用 Host 每次激活随机生成的一次性令牌校验调用方——令牌只出现
 * 在需要认证才能读到的设置文档里，所以拿不到它的页面既不能探测也不能删除。
 *
 * 这里只放与 Cordis 无关的纯函数和 HTTP 适配；某个服务在哪一层、怎么删，由 Host 半边
 * 决定后通过 {@link McpActionHandler} 传入。
 *
 * @module @mosaicaccount/dsh-mcp-rack
 */

import { timingSafeEqual } from 'node:crypto'
import { chmod, rename, stat, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { isMap, isScalar, isSeq, parseDocument } from 'yaml'
import { MCP_CONFIG_SERVERS_KEY, SERVER_NAME_PATTERN } from './servers.ts'

/** 设置页面触发手动操作的固定路由。 */
export const ACTION_PATH = '/mcp-servers/action'

/** 请求体上限：一条操作只有动作名、服务名和令牌。 */
const BODY_LIMIT = 4096

/** 设置页面能发起的手动操作。 */
export type McpActionName = 'test' | 'delete'

/** 一次手动探测的结果；失败时带上卡住的阶段。 */
export type McpTestResult =
  | {
    ok: true
    /** 服务声明的工具数量。 */
    toolCount: number
    /** 工具列表是否因为上限被截断。 */
    truncated: boolean
    /** 服务端在 `initialize` 里自报的名称。 */
    serverName?: string
    /** 服务端在 `initialize` 里自报的版本。 */
    serverVersion?: string
    /** 连接加列工具的总耗时（毫秒）。 */
    durationMs?: number
    /** 探测结束后的清理问题；不影响本次结果。 */
    cleanupError?: string
  }
  | {
    ok: false
    /** 探测在哪个阶段失败。 */
    stage: 'connect' | 'list'
    /** 失败原因。 */
    message: string
    /** 失败前已经过去的毫秒数。 */
    durationMs?: number
    /** 探测结束后的清理问题。 */
    cleanupError?: string
  }

/** 一次删除的结果；`restart` 表示需要重启 harness 才完全生效。 */
export type McpDeleteResult =
  | { ok: true; restart: boolean; message?: string }
  | { ok: false; message: string }

/** 动作路由的响应体。 */
export type McpActionResponse =
  | { ok: true; action: 'test'; test: McpTestResult }
  | { ok: true; action: 'delete'; removal: McpDeleteResult }
  | { ok: false; action?: McpActionName; error: string }

/** Host 半边提供给路由的操作实现。 */
export interface McpActionHandler {
  /** 当前激活期的一次性令牌。 */
  token: () => string
  /** 真实探测一个服务，不触碰正在运行的实例。 */
  test: (name: string) => Promise<McpTestResult>
  /** 按服务所在的配置层删除它。 */
  remove: (name: string) => Promise<McpDeleteResult>
}

/** 取一条错误的可读说明。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 是否是普通对象（不是数组、null 或标量）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 取一个非负有限数字。 */
function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * 把 bridge 的探测结果（`McpProbeResult`）收窄成本包的线上形状。
 *
 * 结果是 bridge 的运行期值，不是本包的类型；逐字段读取，读不懂的阶段按连接失败处理。
 * @param value - `probeServer()` 的返回值。
 * @returns 页面可直接展示的探测结果。
 */
export function probeResultOf(value: unknown): McpTestResult {
  if (!isRecord(value)) return { ok: false, stage: 'connect', message: 'the bridge returned no probe result' }
  const durationMs = number(value.durationMs)
  const cleanupError = typeof value.cleanupError === 'string' && value.cleanupError !== ''
    ? value.cleanupError
    : undefined
  const shared = {
    ...durationMs === undefined ? {} : { durationMs },
    ...cleanupError === undefined ? {} : { cleanupError },
  }
  if (value.ok === true) {
    const names = Array.isArray(value.toolNames)
      ? value.toolNames.filter((name): name is string => typeof name === 'string')
      : []
    const info = isRecord(value.serverInfo) ? value.serverInfo : undefined
    const serverName = typeof info?.name === 'string' ? info.name : undefined
    const serverVersion = typeof info?.version === 'string' ? info.version : undefined
    return {
      ok: true,
      toolCount: names.length,
      truncated: value.truncated === true,
      ...serverName === undefined ? {} : { serverName },
      ...serverVersion === undefined ? {} : { serverVersion },
      ...shared,
    }
  }
  return {
    ok: false,
    stage: value.stage === 'list' ? 'list' : 'connect',
    message: typeof value.message === 'string' && value.message !== ''
      ? value.message
      : 'the probe failed without a diagnostic',
    ...shared,
  }
}

/**
 * 从 profile 补丁 YAML 里删掉一条插入的 bridge 行。
 *
 * 保留文件里的注释与其他行的原始写法：`yaml` 的 Document 只在被删除的位置上改动。
 * `!!js` 标签按 Inert 标量解析，和 `dsh-config-editor` 的做法一致。
 * @param source - profile 补丁文件的完整文本。
 * @param rowId - 行在补丁里的 id（Loader 条目的 `options.id`）。
 * @param moduleName - 该行导入的模块名；避免误删同 id 的无关行。
 * @returns 新文本，以及是否真的删掉了一行。
 * @throws 文件不是合法的 YAML 序列时抛出。
 */
export function removeInsertedRow(
  source: string,
  rowId: string,
  moduleName: string,
): { text: string; removed: boolean } {
  const document = parseDocument(source, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  })
  const error = document.errors[0]
  if (error !== undefined) throw error
  const targets: (string | number)[][] = []
  const matches = (node: unknown): boolean => isMap(node)
    && node.get('id') === rowId
    && node.get('name') === moduleName
  const walk = (node: unknown, path: (string | number)[]): void => {
    if (isSeq(node)) {
      node.items.forEach((item, index) => {
        const itemPath = [...path, index]
        if (matches(item)) targets.push(itemPath)
        else walk(item, itemPath)
      })
      return
    }
    if (!isMap(node)) return
    for (const pair of node.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') continue
      walk(pair.value, [...path, pair.key.value])
    }
  }
  walk(document.contents, [])
  // 同一序列里从后往前删，前面的下标才不会因为删除而移动。
  const ordered = targets.toSorted(comparePaths)
  for (const path of ordered) document.deleteIn(path)
  if (ordered.length === 0) return { text: source, removed: false }
  pruneEmpty(document)
  // 按原文件的流式集合风格输出，避免把 `["mcp"]` 改写成 `[ "mcp" ]` 这类无关 diff。
  return { text: document.toString({ flowCollectionPadding: usesFlowPadding(source) }), removed: true }
}

/**
 * 原文件在流式集合（`[...]` / `{...}`）里是否带空格。
 *
 * 只是一个输出风格提示：`yaml` 默认会把 `["mcp"]` 重新写成 `[ "mcp" ]`，虽然语义等价，
 * 但会让一次删除在 diff 里带上许多无关行。
 * @param source - 原始 YAML 文本。
 * @returns 是否按带空格的风格输出。
 */
function usesFlowPadding(source: string): boolean {
  return /[[{]\s+[^\s\]}]/.test(source)
}

/** 收集满足条件的节点路径；`inSequence` 区分序列项与普通键值。 */
function collectPaths(
  root: unknown,
  match: (node: unknown, parentKey: string | undefined, inSequence: boolean) => boolean,
): (string | number)[][] {
  const found: (string | number)[][] = []
  const walk = (
    node: unknown,
    path: (string | number)[],
    parentKey: string | undefined,
    inSequence: boolean,
  ): void => {
    if (match(node, parentKey, inSequence)) {
      found.push(path)
      return
    }
    if (isSeq(node)) {
      node.items.forEach((item, index) => { walk(item, [...path, index], parentKey, true) })
      return
    }
    if (!isMap(node)) return
    for (const pair of node.items) {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') continue
      walk(pair.value, [...path, pair.key.value], pair.key.value, false)
    }
  }
  walk(root, [], parentKeyNone, false)
  return found
}

/** 根节点没有父键；用一个不可能出现的字符串占位。 */
const parentKeyNone = '\u0000root'

/**
 * 删掉删除后留下的空壳：空的 `insert:` 列表，以及因此变成空映射的补丁行。
 *
 * 只清理由本次删除造成的空结构：`insert: []` 与序列里的 `{}` 都没有意义，而
 * `config: {}` 这类空值不是序列项，不会被碰到。
 * @param document - 已被修改的补丁文档。
 */
function pruneEmpty(document: ReturnType<typeof parseDocument>): void {
  const loose = document as unknown as {
    deleteIn: (path: (string | number)[]) => void
    contents: unknown
  }
  // 先删空的 insert 列表。
  const emptyInserts = collectPaths(loose.contents, (node, parentKey) =>
    parentKey === 'insert' && isSeq(node) && node.items.length === 0)
  for (const path of emptyInserts.toSorted(comparePaths)) loose.deleteIn(path)
  // 再删因此变成空映射的序列项（例如只剩 `insert` 的那一行）。
  const emptyRows = collectPaths(loose.contents, (node, _parentKey, inSequence) =>
    inSequence && isMap(node) && node.items.length === 0)
  for (const path of emptyRows.toSorted(comparePaths)) loose.deleteIn(path)
}

/** 路径比较：先比长度，再从尾部逐个比较，深的、靠后的路径先删。 */
function comparePaths(left: (string | number)[], right: (string | number)[]): number {
  if (left.length !== right.length) return right.length - left.length
  for (let index = left.length - 1; index >= 0; index -= 1) {
    const a = left[index]!
    const b = right[index]!
    if (a === b) continue
    return typeof a === 'number' && typeof b === 'number' ? b - a : String(b).localeCompare(String(a))
  }
  return 0
}

/**
 * 从 `mcp.json` 文本里删掉一条服务。
 *
 * 这个文件是用户可手写的数据，但格式固定为 JSON；这里只重写这一条，其他条目与顶层
 * 字段保持不变，缩进统一为两个空格。
 * @param source - `mcp.json` 的完整文本。
 * @param name - 要删除的服务名。
 * @returns 新文本，以及是否真的删掉了一条。
 * @throws 文本不是合法的 `mcp.json` 文档时抛出。
 */
export function removeJsonServer(source: string, name: string): { text: string; removed: boolean } {
  let document: unknown
  try {
    document = JSON.parse(source)
  } catch (error) {
    throw new Error(`mcp.json is not valid JSON: ${messageOf(error)}`)
  }
  if (!isRecord(document)) throw new Error('mcp.json must contain a JSON object')
  const declared = document[MCP_CONFIG_SERVERS_KEY]
  if (!isRecord(declared) || !Object.hasOwn(declared, name)) return { text: source, removed: false }
  const servers = { ...declared }
  delete servers[name]
  return {
    text: `${JSON.stringify({ ...document, [MCP_CONFIG_SERVERS_KEY]: servers }, null, 2)}\n`,
    removed: true,
  }
}

/**
 * 原子写一个文本文件：先写同目录临时文件，保留原权限后再改名覆盖。
 * @param path - 目标文件。
 * @param text - 新内容。
 */
export async function writeTextAtomic(path: string, text: string): Promise<void> {
  let mode: number | undefined
  try {
    mode = (await stat(path)).mode
  } catch {
    mode = undefined
  }
  const temporary = `${path}.${String(process.pid)}.${Date.now()}.tmp`
  await writeFile(temporary, text, mode === undefined ? undefined : { mode })
  if (mode !== undefined) await chmod(temporary, mode)
  await rename(temporary, path)
}

/** 校验一条动作请求：动作名、服务名与令牌都必须是预期形状。 */
export function actionRequestOf(value: unknown): { action: McpActionName; name: string; token: string } | undefined {
  if (!isRecord(value)) return undefined
  const { action, name, token } = value
  if (action !== 'test' && action !== 'delete') return undefined
  if (typeof name !== 'string' || !SERVER_NAME_PATTERN.test(name)) return undefined
  if (typeof token !== 'string' || token === '') return undefined
  return { action, name, token }
}

/** 定长比较两个令牌；空期望值一律拒绝。 */
function sameToken(actual: string, expected: string): boolean {
  if (expected === '') return false
  const left = Buffer.from(actual, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  return left.byteLength === right.byteLength && timingSafeEqual(left, right)
}

/** 读完请求体，超过上限立即停止。 */
async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += buffer.byteLength
    if (size > limit) throw new Error('request body is too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 写一个 JSON 响应。 */
function send(res: ServerResponse, status: number, body: McpActionResponse): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

/**
 * 处理一次动作请求：只接受 POST + JSON、校验令牌，然后把操作交给 Host 半边。
 *
 * 协议层的问题用 4xx 回答；操作本身失败（服务不存在、文件不能写）以 200 + `ok: false`
 * 回答，页面直接展示原因。
 * @param req - HTTP 请求。
 * @param res - HTTP 响应。
 * @param handler - Host 半边的操作实现。
 */
export async function serveAction(
  req: IncomingMessage,
  res: ServerResponse,
  handler: McpActionHandler,
): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' }).end()
    return
  }
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
  if (!contentType.startsWith('application/json')) {
    send(res, 415, { ok: false, error: 'content-type must be application/json' })
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(await readBody(req, BODY_LIMIT))
  } catch (error) {
    send(res, 400, { ok: false, error: messageOf(error) })
    return
  }
  const request = actionRequestOf(parsed)
  if (request === undefined) {
    send(res, 400, { ok: false, error: 'invalid action request' })
    return
  }
  if (!sameToken(request.token, handler.token())) {
    send(res, 403, { ok: false, error: 'action token mismatch' })
    return
  }
  try {
    if (request.action === 'test') {
      send(res, 200, { ok: true, action: 'test', test: await handler.test(request.name) })
      return
    }
    send(res, 200, { ok: true, action: 'delete', removal: await handler.remove(request.name) })
  } catch (error) {
    send(res, 500, { ok: false, action: request.action, error: messageOf(error) })
  }
}

/** 本插件用到的 webServer 面：只注册一条固定路由。 */
interface WebServerLike {
  register: (route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }) => () => void
}

/**
 * 在部署提供 webServer 时注册动作路由；没有 webServer 的部署（纯 CLI）静默跳过，
 * 页面上的按钮会得到“当前部署不支持”的结果。
 * @param ctx - 动作路由的拥有者上下文。
 * @param handler - Host 半边的操作实现。
 */
export function registerActionRoute(ctx: Context, handler: McpActionHandler): void {
  const webServer = ctx.get('webServer') as WebServerLike | undefined
  if (webServer === undefined) return
  try {
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: ACTION_PATH,
      // 返回 promise，web server 与测试都可以等这一次操作真正写完响应。
      handler: (req, res) => serveAction(req, res, handler),
    }), 'mcp-servers: action route')
  } catch (error: unknown) {
    // 路由冲突只让按钮不可用，不该拖垮整个设置页面与所有已挂载的服务。
    ctx.logger.warn(`mcp-servers: cannot register ${ACTION_PATH}: ${messageOf(error)}`)
  }
}
