/**
 * 独立插件包的构建配置。
 *
 * 一次 `tsdown` 产出两个产物：
 *
 * - `lib/index.js` —— Cordis Loader 为 `@mosaicaccount/dsh-mcp-rack` 那一行导入的 Node 半边。
 *   纯 ESM，无任何运行时依赖：schemastery 被内联，因此剩下的唯一裸标识符就是
 *   Loader 自己去解析的 bridge 包。
 * - `lib/client.js` —— 浏览器半边，采用 DSH Web 外壳客户端模块系统所服务的那种确切
 *   产物格式：一个惰性 CommonJS 工厂，交给
 *   `window.__ModuleLoader__.load({ id, factory })`，它的 `require` 由外壳冻结的模块
 *   表回答，而不是由打包器回答。
 *
 * 浏览器半边所需的一切都被内联；CSS Modules 也在这里编译（一个位于 harness 仓库
 * 之外的包拿不到它的构建插件）。
 *
 * @module @mosaicaccount/dsh-mcp-rack/build
 */

import { readFile } from 'node:fs/promises'
import { dirname, relative, resolve as resolvePath, sep } from 'node:path'
import { transform } from 'lightningcss'
import { defineConfig } from 'tsdown'
// tsdown 0.23 把插件类型从 `Plugin` 改名为 `TsdownPlugin`（Rolldown 插件 + tsdown 钩子）。
import type { TsdownPlugin, UserConfig } from 'tsdown'

/** 包名，会写进模块加载交接协议与样式元数据。 */
const PACKAGE_NAME = '@mosaicaccount/dsh-mcp-rack'

/**
 * DSH Web 外壳已经共享进它那张冻结模块表的标识符。动态插件产物必须把这些保留为
 * `require(...)` 调用，这样每个插件看到的是同一个 React、Cordis 与 slots 实例。
 * DSH 0.3 起 ui-slots / ui-primitives / ui-dockkit 是动态插件，消费方从 `/client`
 * 子路径取它们的客户端导出；模块表对裸包名与 `/client` 归一化到同一行。
 * 这里只是外壳自己那份列表的构建期镜像，不是可以自由选择的东西。
 */
const PLATFORM_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots/client',
  '@deepseek-ai/dsh-client-ui-primitives/client',
  '@deepseek-ai/dsh-client-ui-dockkit/client',
]

/**
 * 在基线之上、本包额外请求的模块表条目。本插件只通过 Cordis 服务触达 ui-settings 与
 * locale，因此没有额外请求。
 */
const REQUESTED_MODULES: readonly string[] = []

const CLIENT_EXTERNALS = new Set([...PLATFORM_MODULES, ...REQUESTED_MODULES])

/** 内置的框架库不承载跨插件的运行时同一性，因此直接内联。 */
const INLINE_SAFE = /^@deepseek-ai\/(cosmokit|schemastery)(\/|$)/

const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

/**
 * 本次客户端构建收集到的样式表。DSH 0.3 的模块加载器会在挂载插件时读取注册里的
 * `meta.stylesheets` 并安装样式，卸载或热替换时再把它撤掉；旧的“模块求值时自己
 * 往 document.head 塞 style 标签”在动态组合里会泄漏。
 */
const compiledStyles = new Map<string, string>()

/**
 * 把 `*.module.css` 编译成带哈希的类名映射，并收集编译后的 CSS 文本供产物注册
 * `meta.stylesheets`。虚拟 id 让样式表绕开 tsdown 自己的 CSS 管线，否则就需要再
 * 引入一个构建插件。
 */
function cssModulesPlugin(): TsdownPlugin {
  return {
    name: 'dsh-css-modules-inline',
    buildStart() {
      compiledStyles.clear()
    },
    resolveId(source: string, importer: string | undefined) {
      if (!source.endsWith('.module.css')) return null
      const absolute = importer === undefined ? source : resolvePath(dirname(importer), source)
      return CSS_VIRTUAL_PREFIX + absolute + CSS_VIRTUAL_SUFFIX
    },
    async load(virtualId: string) {
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
      const absoluteId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(absoluteId)
      const { code, exports: cssExports } = transform({
        filename: absoluteId,
        code: await readFile(absoluteId),
        cssModules: { pattern: '[hash]_[local]' },
        minify: true,
      })
      const classMap: Record<string, string> = {}
      for (const [local, exported] of Object.entries(cssExports ?? {})) classMap[local] = exported.name
      const fileId = relative(process.cwd(), absoluteId).split(sep).join('/')
      compiledStyles.set(fileId, code.toString())
      return `export default ${JSON.stringify(classMap)};`
    },
  }
}

/**
 * 生成模块加载交接协议的末尾，把本次构建的 CSS 以描述符形式放进注册的 `meta`。
 * 元数据工厂保持惰性：样式文本只在加载器真正要安装这个模块时才求值。
 */
function moduleRegistrationFooter(): string {
  const stylesheets = [...compiledStyles]
    .map(([fileId, css]) => `${JSON.stringify(fileId)}: { text: () => ${JSON.stringify(css)} }`)
    .join(', ')
  return `return module.exports; }, meta: () => ({ stylesheets: { ${stylesheets} } }) });`
}

/**
 * 在构建期拦下跨插件的值导入。模块表无法回答本包从未请求过的标识符，因此一个不小
 * 心的值导入要么会内联出另一份插件运行时，要么会在浏览器里直接抛错；跨插件协作应
 * 该走 Cordis 服务。
 */
function purityPlugin(): TsdownPlugin {
  return {
    name: 'dsh-client-bundle-purity',
    resolveId(source: string) {
      if (!source.startsWith('@deepseek-ai/')) return null
      if (CLIENT_EXTERNALS.has(source) || INLINE_SAFE.test(source)) return null
      throw new Error(
        `client bundle purity: "${source}" is neither a shell module-table entry nor an inline-safe library; `
        + 'import it with `import type` or collaborate through a Cordis service',
      )
    },
  }
}

/** Loader 导入的 Node 半边。 */
const host: UserConfig = {
  name: PACKAGE_NAME,
  entry: { index: 'src/index.ts' },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2023',
  fixedExtension: false,
  dts: false,
  clean: false,
  deps: {
    // schemastery 以及其他所有裸标识符都被内联：发布出去的包不存在解析不到的运行时
    // 依赖。bridge 根本不会被导入——Loader 是用配置行里的名字去解析它的。
    neverBundle: () => false,
    alwaysBundle: () => true,
  },
}

/** 浏览器半边，采用外壳的动态插件产物格式。 */
const client: UserConfig = {
  name: `${PACKAGE_NAME}/client`,
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib',
  format: ['cjs'],
  platform: 'browser',
  target: 'es2023',
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: (specifier: string) => CLIENT_EXTERNALS.has(specifier),
    alwaysBundle: (specifier: string) => !CLIENT_EXTERNALS.has(specifier),
  },
  inputOptions: {
    // CJS 输出不会被 tsdown 当作浏览器产物；这里显式声明平台，既保留浏览器解析，
    // 又避免构建时出现"platform: 'browser' 被忽略"的警告。
    platform: 'browser',
    resolve: {
      conditionNames: ['production', 'browser', 'import', 'module', 'default'],
    },
  },
  // 浏览器产物会内联那些读取构建期全局量的依赖（zustand 会探测 `import.meta.env`），
  // 而 CommonJS 输出承载不了它。
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    'import.meta.env.MODE': JSON.stringify('production'),
    'import.meta.env': JSON.stringify({ MODE: 'production' }),
  },
  plugins: [purityPlugin(), cssModulesPlugin()],
  outputOptions: {
    entryFileNames: 'client.js',
    sourcemapExcludeSources: false,
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_NAME)}, factory: (require) => {`,
    footer: moduleRegistrationFooter,
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

export default defineConfig([host, client])
