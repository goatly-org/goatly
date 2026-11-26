import fs from "node:fs"
import Module, { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createHash } from "node:crypto"
import type { Rolldown } from "vite"
import { isBun } from "../utils/runtime"
import { threadId } from "node:worker_threads"

const TS_EXT = /\.(ts|mts|cts|tsx|jsx)$/
const ID_RE = /^[\w@][\w./@-]*$/

/**
 * Candidate extensions for Gatsby API files. TypeScript first: little-gatsby treats TS as first-class.
 */
export const API_FILE_EXTENSIONS = [".ts", ".mts", ".tsx", ".cts", ".js", ".mjs", ".cjs", ".jsx"]

/** Finds `<dir>/<base>.{ts,mts,js,...}` */
export function resolveApiFile(dir: string, base: string): string | undefined {
  for (const ext of API_FILE_EXTENSIONS) {
    const file = path.join(dir, base + ext)
    if (fs.existsSync(file)) return file
  }
  return undefined
}

function isInNodeModules(file: string) {
  return file.split(path.sep).includes("node_modules")
}

export interface ImportModuleOptions {
  /** force bundling even for plain JS in node_modules */
  bundle?: boolean
  /** extra aliases applied during bundling (e.g. gatsby -> little-gatsby) */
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
  const code = await bundleFile(file, options)
  const hash = createHash("sha1").update(code).digest("hex").slice(0, 8)
  if (typeof Module.registerHooks === "function") {
    // served from memory under the original's URL plus the code's hash (bare specifiers resolve
    // exactly like in the source): nothing is written next to it, and the URL stays the same while
    // the code does (the compile cache keeps one entry per file, not one per build and thread).
    // The directory's real path, as Node's resolver makes it (symlinked plugin dirs and sites), but
    // the file's own name (a symlinked file resolves from the link's directory, like a file next to
    // it), and resolved here, so the load hook gets exactly this URL
    const real = path.join(fs.realpathSync(path.dirname(file)), path.basename(file))
    const url = `${pathToFileURL(real).href}?lg=${hash}`
    const hooks = Module.registerHooks({
      resolve: (specifier, context, nextResolve) =>
        specifier === url ? { url, shortCircuit: true } : nextResolve(specifier, context),
      load: (u, context, nextLoad) =>
        u === url ? { format: "module", source: code, shortCircuit: true } : nextLoad(u, context),
    })
    try {
      return (await import(url)) as T
    } finally {
      hooks.deregister()
    }
  }
  // Bun (no registerHooks): write next to the original so that bare specifiers resolve exactly
  // like in the source.
  const tmpFile = `${file}.lg-${hash}-${process.pid}-${threadId}.mjs`
  await fs.promises.writeFile(tmpFile, code)
  try {
    return (await import(pathToFileURL(tmpFile).href)) as T
  } finally {
    await fs.promises.rm(tmpFile, { force: true })
  }
}

let viteRolldown: Promise<typeof Rolldown> | undefined

/**
 * The rolldown that Vite runs, resolved from Vite's own location. little-gatsby does not depend on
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

export async function bundleFile(file: string, options: ImportModuleOptions = {}): Promise<string> {
  const { rolldown } = await loadViteRolldown()
  const dirnameVar = "__lg_injected_dirname"
  const filenameVar = "__lg_injected_filename"
  const importMetaUrlVar = "__lg_injected_import_meta_url"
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
      {
        name: "little-gatsby:inject-file-scope-variables",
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
      format: "esm",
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
