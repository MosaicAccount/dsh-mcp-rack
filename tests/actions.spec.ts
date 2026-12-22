/**
 * 设置页面的手动操作：一次性探测结果的收窄、两种配置文件的删除、动作路由的请求校验，
 * 以及原子写入。路由的操作实现由 Host 半边注入，这里用替身验证协议层。
 */

import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  ACTION_PATH,
  probeResultOf,
  registerActionRoute,
  removeInsertedRow,
  removeJsonServer,
  serveAction,
  writeTextAtomic,
} from '../src/actions.ts'
import type { McpActionHandler } from '../src/actions.ts'
import { fakeRequest, fakeResponse } from './support/http-stub.ts'

const MODULE = '@deepseek-ai/dsh-mcp-client'

let root: string | undefined

afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** 一份带注释、两条插入行和一个 `!!js` 值的 profile 补丁。 */
const PATCH = `# 手写的补丁层
- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: dark
- insert:
    - id: mcp-showdoc
      name: "${MODULE}"
      config:
        serverName: showdoc
        transport: streamable-http
        url: https://showdoc.invalid/mcp
    - id: mcp-files
      name: "${MODULE}"
      config:
        serverName: files
        transport: stdio
        command: mcp-files
- id: dynamic
  name: something
  config:
    value: !!js ctx.home
`

describe('removeInsertedRow', () => {
  it('只删掉目标插入行，保留注释、其他行与 !!js 值', () => {
    const outcome = removeInsertedRow(PATCH, 'mcp-showdoc', MODULE)
    expect(outcome.removed).toBe(true)
    expect(outcome.text).not.toContain('showdoc')
    expect(outcome.text).toContain('mcp-files')
    expect(outcome.text).toContain('# 手写的补丁层')
    expect(outcome.text).toContain('!!js ctx.home')
    expect(outcome.text).toContain('\- id: dynamic')
    // 同一 insert 列表里还有别的行，列表要继续保留。
    expect(outcome.text).toContain('insert:')
    expect(outcome.text).toContain('mcp-files')
  })

  it('删除唯一的插入行时整段 insert 一起消失', () => {
    const single = [
      '- id: keep',
      '  name: something',
      '- insert:',
      '    - id: only',
      `      name: "${MODULE}"`,
      '      config:',
      '        serverName: only',
      '',
    ].join('\n')
    const outcome = removeInsertedRow(single, 'only', MODULE)
    expect(outcome.removed).toBe(true)
    expect(outcome.text).not.toContain('insert:')
    expect(outcome.text).not.toContain('only')
    expect(outcome.text).toContain('- id: keep')
  })

  it('行不存在时原样返回', () => {
    const outcome = removeInsertedRow(PATCH, 'mcp-missing', MODULE)
    expect(outcome.removed).toBe(false)
    expect(outcome.text).toBe(PATCH)
  })

  it('同 id 但模块名不同时不动它', () => {
    const outcome = removeInsertedRow(PATCH, 'mcp-showdoc', '@example/other')
    expect(outcome.removed).toBe(false)
    expect(outcome.text).toBe(PATCH)
  })

  it('非法 YAML 抛错', () => {
    expect(() => removeInsertedRow('- insert: [', 'x', MODULE)).toThrow()
  })

  it('保留原文件流式集合的空格风格', () => {
    const compact = [
      '- id: keep',
      '  name: something',
      '  config:',
      '    args: ["mcp"]',
      '- insert:',
      '    - id: gone',
      `      name: "${MODULE}"`,
      '      config:',
      '        serverName: gone',
      '',
    ].join('\n')
    expect(removeInsertedRow(compact, 'gone', MODULE).text).toContain('args: ["mcp"]')

    const padded = compact.replace('args: ["mcp"]', 'args: [ "mcp" ]')
    expect(removeInsertedRow(padded, 'gone', MODULE).text).toContain('args: [ "mcp" ]')
  })
})

describe('removeJsonServer', () => {
  const source = `${JSON.stringify({
    mcpServers: {
      alpha: { command: 'alpha-server' },
      beta: { url: 'http://127.0.0.1:9/mcp' },
    },
    other: true,
  }, null, 2)}\n`

  it('删掉一条并保留其他内容', () => {
    const outcome = removeJsonServer(source, 'alpha')
    expect(outcome.removed).toBe(true)
    expect(JSON.parse(outcome.text)).toEqual({
      mcpServers: { beta: { url: 'http://127.0.0.1:9/mcp' } },
      other: true,
    })
    expect(outcome.text.endsWith('\n')).toBe(true)
  })

  it('条目不存在或文件没有服务映射时原样返回', () => {
    expect(removeJsonServer(source, 'gamma')).toEqual({ text: source, removed: false })
    const bare = '{ "other": true }\n'
    expect(removeJsonServer(bare, 'alpha')).toEqual({ text: bare, removed: false })
  })

  it('非法 JSON 抛错', () => {
    expect(() => removeJsonServer('{', 'alpha')).toThrow(/not valid JSON/)
  })
})

describe('probeResultOf', () => {
  it('把成功的探测结果收窄成工具数量与耗时', () => {
    expect(probeResultOf({
      ok: true,
      serverInfo: { name: 'showdoc', version: '1.2.3' },
      toolNames: ['a', 'b', 'c'],
      truncated: false,
      durationMs: 42,
      closeConfirmed: true,
    })).toEqual({
      ok: true,
      toolCount: 3,
      truncated: false,
      serverName: 'showdoc',
      serverVersion: '1.2.3',
      durationMs: 42,
    })
  })

  it('保留失败阶段、原因与清理问题', () => {
    expect(probeResultOf({
      ok: false,
      stage: 'list',
      message: 'boom',
      durationMs: 7,
      closeConfirmed: false,
      cleanupError: 'unclosed',
    })).toEqual({
      ok: false,
      stage: 'list',
      message: 'boom',
      durationMs: 7,
      cleanupError: 'unclosed',
    })
  })

  it('读不懂的阶段按连接失败处理，缺失的诊断给出兜底文案', () => {
    expect(probeResultOf({ ok: false, stage: 'teleport', message: '' })).toEqual({
      ok: false,
      stage: 'connect',
      message: 'the probe failed without a diagnostic',
    })
    expect(probeResultOf(undefined)).toMatchObject({ ok: false, stage: 'connect' })
  })
})

/** 一份只记录调用的操作实现。 */
function handler(overrides: Partial<McpActionHandler> = {}): McpActionHandler {
  return {
    token: () => 'secret-token',
    test: vi.fn(async () => ({ ok: true as const, toolCount: 1, truncated: false })),
    remove: vi.fn(async () => ({ ok: true as const, restart: false })),
    ...overrides,
  }
}

describe('serveAction', () => {
  it('令牌正确时执行测试并返回结果', async () => {
    const actions = handler()
    const { res, read } = fakeResponse()
    await serveAction(
      fakeRequest(JSON.stringify({ action: 'test', name: 'alpha', token: 'secret-token' })),
      res,
      actions,
    )
    expect(actions.test).toHaveBeenCalledWith('alpha')
    expect(read()).toEqual({
      status: 200,
      body: { ok: true, action: 'test', test: { ok: true, toolCount: 1, truncated: false } },
    })
  })

  it('令牌不匹配一律拒绝，且不执行任何操作', async () => {
    const actions = handler()
    const { res, read } = fakeResponse()
    await serveAction(
      fakeRequest(JSON.stringify({ action: 'delete', name: 'alpha', token: 'wrong' })),
      res,
      actions,
    )
    expect(actions.remove).not.toHaveBeenCalled()
    expect(read()).toEqual({ status: 403, body: { ok: false, error: 'action token mismatch' } })
  })

  it('只接受 POST + JSON', async () => {
    const actions = handler()
    const get = fakeResponse()
    await serveAction(fakeRequest('', { method: 'GET' }), get.res, actions)
    expect(get.read().status).toBe(405)

    const form = fakeResponse()
    await serveAction(
      fakeRequest('a=b', { contentType: 'application/x-www-form-urlencoded' }),
      form.res,
      actions,
    )
    expect(form.read().status).toBe(415)
  })

  it('拒绝读不懂的请求体', async () => {
    const actions = handler()
    const broken = fakeResponse()
    await serveAction(fakeRequest('{'), broken.res, actions)
    expect(broken.read().status).toBe(400)

    const wrongName = fakeResponse()
    await serveAction(
      fakeRequest(JSON.stringify({ action: 'test', name: 'bad name', token: 'secret-token' })),
      wrongName.res,
      actions,
    )
    expect(wrongName.read()).toEqual({ status: 400, body: { ok: false, error: 'invalid action request' } })
  })

  it('操作抛错时以 500 回答并带上原因', async () => {
    const actions = handler({ test: async () => { throw new Error('probe exploded') } })
    const { res, read } = fakeResponse()
    await serveAction(
      fakeRequest(JSON.stringify({ action: 'test', name: 'alpha', token: 'secret-token' })),
      res,
      actions,
    )
    expect(read()).toEqual({ status: 500, body: { ok: false, action: 'test', error: 'probe exploded' } })
  })
})

describe('registerActionRoute', () => {
  it('在部署提供 webServer 时注册固定路由，没有时静默跳过', () => {
    const routes: Array<{ path: string; kind: string; handler: unknown }> = []
    const webCtx = {
      get: () => ({ register: (route: { path: string; kind: string }) => { routes.push(route); return () => {} } }),
      effect: (body: () => () => void) => body(),
    } as unknown as Context
    registerActionRoute(webCtx, handler())
    expect(routes).toMatchObject([{ kind: 'exact', path: ACTION_PATH }])
    expect(typeof routes[0]?.handler).toBe('function')

    const bare = {
      get: () => undefined,
      effect: () => () => {},
    } as unknown as Context
    expect(() => { registerActionRoute(bare, handler()) }).not.toThrow()
  })
})

describe('writeTextAtomic', () => {
  it('原子替换内容并保留文件权限', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-mcp-actions-'))
    const path = join(root, 'mcp.json')
    await writeFile(path, '{}\n', { mode: 0o600 })
    await writeTextAtomic(path, '{"a":1}\n')
    expect(await readFile(path, 'utf8')).toBe('{"a":1}\n')
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })
})
