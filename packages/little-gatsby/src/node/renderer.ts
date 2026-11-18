import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { PluginOption } from "vite"
import { registerRendererNodeHooks } from "./compat/module-hooks"
import { runtimeDir } from "./vite/paths"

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
  context: { root: string },
) => Renderer | Promise<Renderer>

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
}

export interface RendererNodeHooks {
  /** Maps a bare specifier to an absolute file, or returns undefined to leave it alone. */
  resolve?(specifier: string): string | undefined
  /** Rewrites the source of the files matching `filter` (absolute paths with forward slashes). */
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

/** Problems of a `renderer` option in gatsby-config (empty when it is valid). */
export function validateRendererConfig(value: unknown): string[] {
  if (value === undefined) return []
  if (!value || typeof value !== "object" || Array.isArray(value))
    return [
      '"renderer" must be an object: { name, module, options? } (what a renderer package\'s function returns)',
    ]
  const { name, module } = value as Record<string, unknown>
  const problems: string[] = []
  if (typeof name !== "string" || !name) problems.push('"renderer.name" must be a string')
  if (typeof module !== "string" || !module) problems.push('"renderer.module" must be a string')
  return problems
}

/** The descriptor with `module` as an absolute path, so that any thread can import it. */
export function resolveRendererDescriptor(
  descriptor: RendererDescriptor,
  root: string,
): RendererDescriptor {
  let file: string
  if (descriptor.module.startsWith("file:")) file = fileURLToPath(descriptor.module)
  else if (path.isAbsolute(descriptor.module)) file = descriptor.module
  else if (descriptor.module.startsWith(".")) file = path.resolve(root, descriptor.module)
  else {
    try {
      file = createRequire(path.join(root, "package.json")).resolve(descriptor.module)
    } catch (e) {
      throw new Error(
        `The renderer "${descriptor.name}" (gatsby-config "renderer") was not found: cannot resolve "${descriptor.module}" from ${root}`,
        { cause: e },
      )
    }
  }
  return { ...descriptor, module: file }
}

let current: Renderer = reactRenderer
let currentDescriptor: RendererDescriptor | undefined

/** The renderer of this thread (the built-in one until `useRenderer` loaded another). */
export function getRenderer(): Renderer {
  return current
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
    return current
  }
  const resolved = resolveRendererDescriptor(descriptor, root)
  if (currentDescriptor?.module === resolved.module) return current
  const mod = await import(pathToFileURL(resolved.module).href)
  const factory: unknown = mod.default?.default ?? mod.default
  if (typeof factory !== "function")
    throw new Error(
      `The renderer "${descriptor.name}" (${resolved.module}) has no default export that is a function`,
    )
  const renderer = await (factory as RendererFactory)(resolved.options, { root })
  for (const key of ["shared", "server", "client"] as const)
    if (typeof renderer?.runtime?.[key] !== "string")
      throw new Error(
        `The renderer "${descriptor.name}" (${resolved.module}) must return runtime.${key}: the path of a module`,
      )
  if (renderer.nodeHooks) registerRendererNodeHooks(renderer.nodeHooks)
  current = renderer
  currentDescriptor = resolved
  return renderer
}
