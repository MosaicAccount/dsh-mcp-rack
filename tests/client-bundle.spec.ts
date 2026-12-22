/**
 * 构建出的浏览器半边交给 DSH 0.3 模块加载器的契约：样式走注册元数据，
 * 而不是加载时自己往 document.head 里塞 <style>。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

const CLIENT_ENTRY = join(fileURLToPath(new URL('..', import.meta.url)), 'lib', 'client.js')

describe.skipIf(!existsSync(CLIENT_ENTRY))('构建出的浏览器半边', () => {
  it('用 meta.stylesheets 交出样式，不再自行注入 style 标签', () => {
    let registration: {
      id?: string
      meta?: () => { stylesheets?: Record<string, { text: (ctx: unknown) => string }> }
    } | undefined
    const code = readFileSync(CLIENT_ENTRY, 'utf8')
    vm.runInNewContext(code, {
      window: {
        __ModuleLoader__: {
          load: (value: typeof registration) => {
            registration = value
          },
        },
      },
    })

    expect(registration?.id).toBe('@mosaicaccount/dsh-mcp-rack')
    const stylesheets = registration?.meta?.().stylesheets ?? {}
    expect(Object.keys(stylesheets)).toEqual(['src/client/McpSection.module.css'])
    expect(stylesheets['src/client/McpSection.module.css']?.text({})).toContain('_section{')
    expect(code).not.toContain('document.head.appendChild')
  })
})
