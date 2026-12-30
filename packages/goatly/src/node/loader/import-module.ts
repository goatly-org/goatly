import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createHash } from "node:crypto"
import type { Rolldown } from "vite"
import { isBun } from "../utils/runtime"
import { isMainThread, threadId } from "node:worker_threads"

const TS_EXT = /\.(ts|mts|cts|tsx|jsx)$/
const ID_RE = /^[\w@][\w./@-]*$/

/**
 * Candidate extensions for Gatsby API files. TypeScript first: goatly treats TS as first-class.
 */
const API_FILE_EXTENSIONS = [".ts", ".mts", ".tsx", ".cts", ".js", ".mjs", ".cjs", ".jsx"]

/** Finds `<dir>/<base>.{ts,mts,js,...}` */
export function resolveApiFile(dir: string, base: string): string | undefined {
  for (const ext of API_FILE_EXTENSIONS) {
    const file = path.join(dir, base + ext)
    if (fs.existsSync(file)) return file
  }
  return undefined
}

/**
 * The temp modules `importModule` writes next to a file (`<file>.goatly-<hash>-<pid>-<thread>.mjs`,
 * `.cjs` when it is compiled to CommonJS):
 * removed once imported, and when the process exits meanwhile (see `pendingTempModules`). One is
 * left behind by a process killed during the import, or by a thread terminated then (e.g. a query
 * worker still starting when the queries are done): a later run removes it (see
 * `removeStaleTempModules`).
 */
export const TEMP_MODULE = /\.goatly-[0-9a-f]{8}-(\d+)-\d+\.[mc]js$/

/**
 * The temp modules this thread is importing. `process.exit()` while one is imported (in a
 * gatsby-config, e.g. after it printed what to run instead) skips the `finally` that removes it, so
 * they are removed when the process exits.
 */
const pendingTempModules = new Set<string>()
let removesOnExit = false

function removeOnExit(tmpFile: string) {
  pendingTempModules.add(tmpFile)
  if (removesOnExit) return
  removesOnExit = true
  process.on("exit", () => {
    for (const file of pendingTempModules) {
      try {
        fs.rmSync(file, { force: true })
      } catch {
        // (held open, or gone with its directory: a later run removes what is left)
      }
    }
  })
}

/**
 * Whether the id is in use: by a process (any process: ids are reused) or, on Linux, by a thread of
 * one.
 */
function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM: it runs, as another user
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** how much older than this process a file is at least when its time says so (coarse clocks) */
const START_MARGIN_MS = 5000
/**
 * No import needs its temp module for this long (it is read when the import starts): an older one
 * was left behind, whatever has its id now.
 */
const MAX_AGE_MS = 3600_000
/** the directories checked by `removeStaleTempModules` */
const sweptDirs = new Set<string>()

/**
 * Removes the temp modules in `dir` that the process that wrote them can't be importing any more:
 * the ones of processes that no longer run, the ones under this process's id that are older than
 * this process (ids are reused, in a container often by every run), and the ones older than an
 * hour. The others stay, also those whose id something else has by now: until a run after that
 * ended, or after that hour. In a container the low ids are in use on every run (the launcher, the
 * threads), and on the host by the system. Once per directory, and on the main thread only:
 * workers load files from the directories it loaded from, and the main thread's start is the
 * process's.
 *
 * `written` is a file the caller has just written in `dir`: its time is the file system's "now".
 * That clock isn't always this process's (a share whose server's clock is behind, a faked clock),
 * and a temp module that another process wrote a moment ago must not look hours old: a build's
 * bundling process would remove the ones its query workers are importing.
 */
export function removeStaleTempModules(dir: string, written?: string): void {
  if (!isMainThread || sweptDirs.has(dir)) return
  sweptDirs.add(dir)
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  let now = Date.now()
  try {
    if (written) now = fs.statSync(written).mtimeMs
  } catch {
    // (this process's time then)
  }
  const started = now - process.uptime() * 1000
  for (const name of names) {
    const pid = Number(TEMP_MODULE.exec(name)?.[1])
    if (!pid) continue
    const file = path.join(dir, name)
    try {
      const { mtimeMs } = fs.statSync(file)
      const stale =
        mtimeMs < now - MAX_AGE_MS ||
        (pid === process.pid ? mtimeMs < started - START_MARGIN_MS : !isProcessRunning(pid))
      if (stale) fs.rmSync(file, { force: true })
    } catch {
      // (removed meanwhile, or held open: a later run removes what is left)
    }
  }
}

/** the nearest file of that name in the file's directory or above it */
function findUp(dir: string, name: string): string | undefined {
  for (;;) {
    const file = path.join(dir, name)
    if (fs.existsSync(file)) return file
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** parses a tsconfig.json: JSON with comments and trailing commas */
function readJsonc(file: string): any {
  const text = fs
    .readFileSync(file, "utf8")
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ""))
    .replace(/,(\s*[}\]])/g, "$1")
  return JSON.parse(text)
}

/**
 * Whether a file is compiled to CommonJS, as ts-node did with `module: commonjs` (and Gatsby 5
 * does with gatsby-node.ts): then named imports of CommonJS packages that Node's ES module loader
 * can't name (`import { read } from "gray-matter"`) work. For a file whose nearest tsconfig.json
 * says `module: commonjs`, in a package that isn't `"type": "module"`, and not for .mts/.mjs.
 */
function compilesToCommonJs(file: string): boolean {
  if (/\.m[jt]s$/.test(file)) return false
  const dir = path.dirname(file)
  const tsconfig = findUp(dir, "tsconfig.json")
  if (!tsconfig) return false
  try {
    const module = readJsonc(tsconfig).compilerOptions?.module
    if (typeof module !== "string" || module.toLowerCase() !== "commonjs") return false
    const pkg = findUp(dir, "package.json")
    return !pkg || JSON.parse(fs.readFileSync(pkg, "utf8")).type !== "module"
  } catch {
    // (a tsconfig.json or package.json that can't be read: as an ES module, as before)
    return false
  }
}

function isInNodeModules(file: string) {
  return file.split(path.sep).includes("node_modules")
}

export interface ImportModuleOptions {
  /** force bundling even for plain JS in node_modules */
  bundle?: boolean
  /** extra aliases applied during bundling (e.g. gatsby -> goatly) */
  alias?: Record<string, string>
}

/**
 * Loads a Node module written in TypeScript, ESM or CommonJS.
 *
 * On Bun every file is imported natively (Bun runs TS/ESM/CJS out of the box).
 * On Node.js plain JavaScript files inside `node_modules` are loaded natively. Everything else
 * (site files and local plugins, any TypeScript) is bundled with Rolldown first –
 * this gives full TS support (incl. enums, path-less imports, JSX) without a
 * `ts-node`/babel setup and works for CJS and ESM alike. Bare imports stay external
 * so they are resolved by Node exactly as in the source location.
 */
export async function importModule<T = any>(
  file: string,
  options: ImportModuleOptions = {},
): Promise<T> {
  // Bun natively understands TypeScript, JSX, ESM/CJS interop and __dirname in ESM.
  if (isBun && !options.bundle) {
    return (await import(file)) as T
  }
  const shouldBundle = options.bundle || TS_EXT.test(file) || !isInNodeModules(file)
  if (!shouldBundle) {
    return (await import(pathToFileURL(file).href)) as T
  }
  const format = compilesToCommonJs(file) ? "cjs" : "esm"
  const code = await bundleFile(file, options, format)
  const hash = createHash("sha1").update(code).digest("hex").slice(0, 8)
  // Write next to the original so that bare specifiers resolve exactly like in the source.
  const tmpFile = `${file}.goatly-${hash}-${process.pid}-${threadId}.${format === "cjs" ? "cjs" : "mjs"}`
  removeOnExit(tmpFile)
  try {
    await fs.promises.writeFile(tmpFile, code)
    removeStaleTempModules(path.dirname(tmpFile), tmpFile)
    return (await import(pathToFileURL(tmpFile).href)) as T
  } finally {
    await fs.promises.rm(tmpFile, { force: true })
    pendingTempModules.delete(tmpFile)
  }
}

let viteRolldown: Promise<typeof Rolldown> | undefined

/**
 * The rolldown that Vite runs, resolved from Vite's own location. goatly does not depend on
 * rolldown itself: Vite pins rolldown with a tilde range, so a dependency of our own would install a
 * second rolldown (with a second ~21 MB native binding) whenever the two ranges drift apart.
 */
export function loadViteRolldown(): Promise<typeof Rolldown> {
  if (!viteRolldown) {
    const vitePackage = createRequire(import.meta.url).resolve("vite/package.json")
    viteRolldown = import(pathToFileURL(createRequire(vitePackage).resolve("rolldown")).href)
  }
  return viteRolldown
}

const ADAPTER_RE = /^(?:@[^/]+\/)?gatsby-adapter-[^/]+$/
const ADAPTER_IMPORT = "\0goatly-adapter:"

/**
 * `import adapter from "gatsby-adapter-netlify"`, then `adapter()`, as Gatsby's docs show it for
 * gatsby-config.ts. The package is CommonJS compiled from ESM: Node's default import of it is
 * `module.exports`, not the function in its `default` (Gatsby compiles the config to CommonJS, where
 * it is). Here the import is the function, with the exports as properties: `adapter.default()` works
 * as well, which a config written for Node has to use.
 */
function adapterImports(): Rolldown.Plugin {
  return {
    name: "goatly:adapter-imports",
    resolveId(id, _importer, { kind }) {
      if (!ADAPTER_RE.test(id)) return null
      // (require() gives module.exports, as in Node)
      return kind === "import-statement" ? ADAPTER_IMPORT + id : { id, external: true }
    },
    load(id) {
      if (!id.startsWith(ADAPTER_IMPORT)) return null
      const name = JSON.stringify(id.slice(ADAPTER_IMPORT.length))
      return `import exported from ${name}
export * from ${name}
export default typeof exported?.default === "function"
  ? Object.assign((...args) => exported.default(...args), exported)
  : exported
`
    },
  }
}

async function bundleFile(
  file: string,
  options: ImportModuleOptions = {},
  format: "esm" | "cjs" = "esm",
): Promise<string> {
  const { rolldown } = await loadViteRolldown()
  const dirnameVar = "__goatly_injected_dirname"
  const filenameVar = "__goatly_injected_filename"
  const importMetaUrlVar = "__goatly_injected_import_meta_url"
  const bundle = await rolldown({
    input: file,
    platform: "node",
    logLevel: "silent",
    resolve: {
      alias: options.alias,
      extensions: [".ts", ".tsx", ".mts", ".cts", ".mjs", ".js", ".jsx", ".cjs", ".json"],
      mainFields: ["module", "main"],
    },
    transform: {
      define: {
        __dirname: dirnameVar,
        __filename: filenameVar,
        "import.meta.url": importMetaUrlVar,
        "import.meta.dirname": dirnameVar,
        "import.meta.filename": filenameVar,
      },
      jsx: { runtime: "automatic" },
    },
    external(id, importer) {
      if (id.startsWith("node:")) return true
      if (importer?.startsWith(ADAPTER_IMPORT)) return true
      if (ADAPTER_RE.test(id)) return false
      if (id.startsWith(".") || path.isAbsolute(id)) return false
      if (
        options.alias &&
        Object.keys(options.alias).some((a) => id === a || id.startsWith(`${a}/`))
      )
        return false
      // bare specifier => external, unless the importer lives in node_modules and is being bundled anyway
      return ID_RE.test(id) || !importer
    },
    plugins: [
      adapterImports(),
      {
        name: "goatly:inject-file-scope-variables",
        transform: {
          filter: { id: /\.(m|c)?[jt]sx?$/ },
          handler(code, id) {
            if (!/__dirname|__filename|import\.meta/.test(code)) return null
            const injectValues =
              `const ${dirnameVar} = ${JSON.stringify(path.dirname(id))};` +
              `const ${filenameVar} = ${JSON.stringify(id)};` +
              `const ${importMetaUrlVar} = ${JSON.stringify(pathToFileURL(id).href)};`
            return { code: injectValues + code, map: null }
          },
        },
      },
    ],
  })
  try {
    const { output } = await bundle.generate({
      format,
      sourcemap: "inline",
      codeSplitting: false,
    })
    return output[0].code
  } finally {
    await bundle.close()
  }
}

/** Returns the module's API object, unwrapping CJS `default` exports. */
export function normalizeModuleExports(mod: any): Record<string, any> {
  if (!mod) return {}
  // `module.exports = { ... }` loaded via import() => { default: {...}, ...named }
  if (mod.default && typeof mod.default === "object" && !Array.isArray(mod.default)) {
    const keys = Object.keys(mod).filter((k) => k !== "default" && k !== "module.exports")
    if (keys.length === 0 || mod.__esModule || mod.default.__esModule)
      return { ...mod.default, ...pick(mod, keys) }
    return { ...mod.default, ...pick(mod, keys) }
  }
  return mod
}

function pick(obj: any, keys: string[]) {
  const out: Record<string, any> = {}
  for (const k of keys) out[k] = obj[k]
  return out
}
