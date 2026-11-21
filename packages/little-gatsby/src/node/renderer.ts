import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import v8 from "node:v8"
import type { PluginOption } from "vite"
import type { HeadMode } from "../runtime/renderers/types"
import { setRendererNodeHooks } from "./compat/module-hooks"
import { importModule } from "./loader/import-module"
import { runtimeDir } from "./vite/paths"
import { reporter } from "./reporter"

/**
 * A renderer is what turns React elements into HTML on the server and into DOM in the browser.
 * little-gatsby's own renders with react-dom 18 or 19 (whichever the site installs). The
 * `renderer` option in gatsby-config replaces it with a package that renders the same components
 * with another implementation of React's API.
 *
 * The option is a plain, serializable description (render workers get it as worker data): the
 * module it names is imported in every thread that needs the renderer.
 */
export interface RendererDescriptor {
  name: string
  /** Module whose default export is a `RendererFactory`: a package name, or a path relative to the site. */
  module: string
  /** Passed to the factory. Must survive a structured clone. */
  options?: unknown
}

export type RendererFactory = (
  options: unknown,
  context: RendererContext,
) => Renderer | Promise<Renderer>

export interface RendererContext {
  /** the site directory */
  root: string
  /**
   * little-gatsby's reporter (in worker threads its output goes to the main thread). The methods
   * can be called detached, e.g. `const { warn } = reporter`.
   */
  reporter: RendererReporter
}

export interface RendererReporter {
  info(message: string): void
  warn(message: string): void
  error(message: string, error?: unknown): void
  verbose(message: string): void
}

/** The reporter for renderers: bound methods, so they work detached. */
const rendererReporter: RendererReporter = {
  info: (message) => reporter.info(message),
  warn: (message) => reporter.warn(message),
  error: (message, error) => reporter.error(message, error),
  verbose: (message) => reporter.verbose(message),
}

export interface Renderer {
  name: string
  /** Absolute paths of the runtime modules (see runtime/renderers/types.ts). */
  runtime: {
    /** `RendererShared`: bundled into the browser and the SSR bundle */
    shared: string
    /** `RendererServer` */
    server: string
    /** `RendererClient` */
    client: string
  }
  /** Additions to the Vite config of every stage. */
  vite?(context: RendererViteContext): RendererViteConfig | Promise<RendererViteConfig>
  /** For modules Node (or Bun) loads itself: gatsby-node files, externals of the SSR bundle. */
  nodeHooks?: RendererNodeHooks
  /**
   * The `headMode` the runtime's shared module exports, when it is the same in every build. Builds
   * then get it as a constant and leave out the code of the other head mode (e.g. the browser's
   * `Head` sync of "portal" mode). It must match the shared module's. Without it, the runtime reads
   * `headMode` from the shared module.
   */
  headMode?: HeadMode
  /**
   * Changes whenever the renderer's HTML can change while the bundles stay the same: its version,
   * the version of what its Node hooks load, the patches they apply. Part of the HTML cache key
   * (with the descriptor), so that pages are rendered again.
   */
  cacheKey?: string
}

export interface RendererViteContext {
  stage: "develop" | "develop-html" | "build-javascript" | "build-html"
  isBuild: boolean
  root: string
}

export interface RendererViteConfig {
  /** Added after little-gatsby's own plugins. */
  plugins?: PluginOption[]
  /** Packages that must resolve to one copy (`resolve.dedupe`). */
  dedupe?: string[]
  /** Specifiers the SSR bundle of a build leaves to the runtime (`ssr.external`). */
  ssrExternal?: string[]
  /**
   * Bare specifiers the renderer provides (e.g. `react`, `react-dom/server`): aliases a plugin sets
   * for them in `onCreateWebpackConfig` are ignored, so they cannot take precedence over the
   * renderer's own resolution. Aliases from gatsby-config `vite` and `onCreateViteConfig` still apply.
   */
  ownedSpecifiers?: string[]
}

export interface RendererNodeHooks {
  /** Maps a bare specifier to an absolute file, or returns undefined to leave it alone. */
  resolve?(specifier: string): string | undefined
  /**
   * The bare specifiers `resolve` maps. Needed on Bun, which has no resolve hook for ESM imports:
   * there each of them becomes a module with the exports of the file `resolve` returns.
   */
  specifiers?: string[]
  /**
   * Rewrites the source of the files matching `filter`. On Node the filter is tested against the
   * absolute path with forward slashes; on Bun it is Bun's `onLoad` filter (the absolute path).
   */
  load?: { filter: RegExp; transform(file: string, code: string): string | undefined }
}

/** The built-in renderer: react-dom 18 or 19. */
export const reactRenderer: Renderer = {
  name: "react",
  runtime: {
    shared: path.join(runtimeDir, "renderers", "react.js"),
    server: path.join(runtimeDir, "renderers", "react-server.js"),
    client: path.join(runtimeDir, "renderers", "react-client.js"),
  },
  vite: ({ isBuild }) => ({
    dedupe: ["react", "react-dom"],
    ssrExternal: isBuild
      ? ["react", "react-dom", "react-dom/server", "react/jsx-runtime", "react/jsx-dev-runtime"]
      : undefined,
  }),
}

/**
 * The head mode of react-dom, resolved from the site like the bundles resolve it: "portal" for
 * react-dom 18, "hoist" for 19 (see runtime/renderers/react.ts). Undefined when react-dom cannot
 * be resolved.
 */
function reactDomHeadMode(root: string): HeadMode | undefined {
  try {
    const require = createRequire(path.join(root, "package.json"))
    const entry = require.resolve("react-dom")
    const { version } = JSON.parse(
      fs.readFileSync(path.join(path.dirname(entry), "package.json"), "utf8"),
    )
    const release = /^(\d+)\.\d+\.\d+$/.exec(version)
    if (release) return Number(release[1]) >= 19 ? "hoist" : "portal"
    // a prerelease (e.g. 18.3.0-canary-…, which has react-dom 19's features): what the runtime checks
    return typeof require(entry).preinit === "function" ? "hoist" : "portal"
  } catch {
    return undefined
  }
}

const HEAD_MODES: readonly unknown[] = ["portal", "hoist"] satisfies HeadMode[]

const reactHeadModes = new Map<string, HeadMode | undefined>()

/** `Renderer.headMode` of this thread's renderer (for the built-in one: of the site's react-dom). */
export function getRendererHeadMode(root: string): HeadMode | undefined {
  if (current !== reactRenderer) return current.headMode
  if (!reactHeadModes.has(root)) reactHeadModes.set(root, reactDomHeadMode(root))
  return reactHeadModes.get(root)
}

/** Problems of a `renderer` option in gatsby-config (empty when it is valid). */
export function validateRendererConfig(value: unknown): string[] {
  if (value === undefined) return []
  if (!value || typeof value !== "object" || Array.isArray(value))
    return [
      '"renderer" must be an object: { name, module, options? } (what a renderer package\'s function returns)',
    ]
  const { name, module, options } = value as Record<string, unknown>
  const problems: string[] = []
  if (typeof name !== "string" || !name) problems.push('"renderer.name" must be a string')
  if (typeof module !== "string" || !module) problems.push('"renderer.module" must be a string')
  // worker threads get a copy of the descriptor, and the HTML cache key serializes it
  try {
    v8.serialize(options)
  } catch (e) {
    problems.push(
      `"renderer.options" must be plain data that worker threads can receive (no functions or class instances): ${(e as Error).message}`,
    )
  }
  return problems
}

/** The descriptor with `module` as an absolute path, so that any thread can import it. */
export async function resolveRendererDescriptor(
  descriptor: RendererDescriptor,
  root: string,
): Promise<RendererDescriptor> {
  let file: string
  if (descriptor.module.startsWith("file:")) file = fileURLToPath(descriptor.module)
  else if (path.isAbsolute(descriptor.module)) file = descriptor.module
  else if (descriptor.module.startsWith(".")) file = path.resolve(root, descriptor.module)
  else {
    try {
      file = await resolveFromSite(descriptor.module, root)
    } catch (e) {
      throw new Error(
        `The renderer "${descriptor.name}" (gatsby-config "renderer") was not found: cannot resolve "${descriptor.module}" from ${root}`,
        { cause: e },
      )
    }
  }
  return { ...descriptor, module: file }
}

const RESOLVE_HELPER = "export default (specifier) => import.meta.resolve(specifier)\n"

/**
 * Resolves a bare specifier from the site like `import` does (the "import" condition, package
 * "imports" of the site), which `require.resolve` cannot: through a module in the site's `.cache`
 * that calls `import.meta.resolve` (it takes no parent URL without a Node flag).
 */
async function resolveFromSite(specifier: string, root: string): Promise<string> {
  const helper = path.join(root, ".cache", "little-gatsby-resolve.mjs")
  let current: string | undefined
  try {
    current = fs.readFileSync(helper, "utf8")
  } catch {}
  if (current !== RESOLVE_HELPER) {
    fs.mkdirSync(path.dirname(helper), { recursive: true })
    fs.writeFileSync(helper, RESOLVE_HELPER)
  }
  const { default: resolve } = await import(pathToFileURL(helper).href)
  const url: string = await resolve(specifier)
  if (!url.startsWith("file:")) throw new Error(`"${specifier}" resolves to ${url}, not a file`)
  return fileURLToPath(url)
}

let current: Renderer = reactRenderer
let currentDescriptor: RendererDescriptor | undefined
/** identity of the loaded renderer: resolved descriptor and site root */
let currentKey: string | undefined

/** The renderer of this thread (the built-in one until `useRenderer` loaded another). */
export function getRenderer(): Renderer {
  return current
}

/**
 * Identifies what renders the HTML, for the HTML cache key: the resolved descriptor (module and
 * options) and the renderer's own `cacheKey`.
 */
export function getRendererFingerprint(): string {
  if (!currentDescriptor) return current.name
  return crypto
    .createHash("sha256")
    .update(v8.serialize(currentDescriptor))
    .update(String(current.cacheKey ?? ""))
    .digest("hex")
}

/** The resolved `renderer` option, for worker threads (undefined with the built-in renderer). */
export function getRendererDescriptor(): RendererDescriptor | undefined {
  return currentDescriptor
}

/**
 * Loads the renderer of a `renderer` option and registers its Node hooks in this thread. Without
 * a descriptor the built-in renderer is used, which needs neither.
 */
export async function useRenderer(
  descriptor: RendererDescriptor | undefined,
  root: string,
): Promise<Renderer> {
  if (!descriptor) {
    current = reactRenderer
    currentDescriptor = undefined
    currentKey = undefined
    setRendererNodeHooks(undefined)
    return current
  }
  const resolved = await resolveRendererDescriptor(descriptor, root)
  const key = crypto
    .createHash("sha256")
    .update(v8.serialize({ ...resolved, root }))
    .digest("hex")
  if (key === currentKey) return current
  // like gatsby-node files: TypeScript and extensionless imports work on Node too
  const mod = await importModule(resolved.module)
  const factory: unknown = mod.default?.default ?? mod.default
  if (typeof factory !== "function")
    throw new Error(
      `The renderer "${descriptor.name}" (${resolved.module}) has no default export that is a function`,
    )
  // a copy, as in worker threads (which get the descriptor as worker data): the same options
  // everywhere, e.g. class instances without their prototype
  const renderer = await (factory as RendererFactory)(structuredClone(resolved.options), {
    root,
    reporter: rendererReporter,
  })
  for (const key of ["shared", "server", "client"] as const)
    if (typeof renderer?.runtime?.[key] !== "string")
      throw new Error(
        `The renderer "${descriptor.name}" (${resolved.module}) must return runtime.${key}: the path of a module`,
      )
  // (a constant in the bundles of builds: another value would silently select the wrong head handling)
  if (renderer.headMode !== undefined && !HEAD_MODES.includes(renderer.headMode))
    throw new Error(
      `The renderer "${descriptor.name}" (${resolved.module}) returned headMode ${JSON.stringify(renderer.headMode)}: it must be "portal", "hoist" or left out`,
    )
  setRendererNodeHooks(renderer.nodeHooks)
  current = renderer
  currentDescriptor = resolved
  currentKey = key
  return renderer
}
