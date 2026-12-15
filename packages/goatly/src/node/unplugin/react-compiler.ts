import { createUnplugin, type UnpluginBuildContext } from "unplugin"
import type { ReactCompilerTransform } from "../vite/react-compiler"

export interface ReactCompilerOptions {
  /** the files whose ids pass: `.js`, `.jsx`, `.ts`, `.tsx` (and their m/c forms) by default */
  id?: RegExp
  /** the files to compile (e.g. the site's own sources) */
  include?: (file: string) => boolean
  /**
   * The compile (see `createReactCompilerTransform`). Two builds that get the same one share its
   * `SharedReactCompilations`: the build that gets to a file first compiles it for both.
   */
  transform: ReactCompilerTransform
}

/**
 * Whether the module is built for the server, and with a source map. Vite: its environment.
 * webpack and Rspack: the compiler's `target` and `devtool`. Other bundlers: a client build with
 * a source map.
 */
function buildOf(ctx: any): { isServer: boolean; sourcemap: boolean } {
  const environment = ctx.environment
  if (environment) {
    const config = environment.config
    const serve = environment.mode === "dev"
    return {
      isServer: config?.consumer === "server",
      sourcemap: serve || config?.build?.sourcemap !== false,
    }
  }
  const native = (ctx as UnpluginBuildContext).getNativeBuildContext?.()
  if (native && (native.framework === "webpack" || native.framework === "rspack")) {
    const { target, devtool } = native.compiler.options as { target?: unknown; devtool?: unknown }
    const targets = Array.isArray(target) ? target : [target]
    return {
      isServer: targets.some((t) => typeof t === "string" && /node|electron/.test(t)),
      sourcemap: devtool !== false,
    }
  }
  return { isServer: false, sourcemap: true }
}

/** React Compiler (Oxc's port) on a module, before its JSX is compiled. */
export const reactCompiler = createUnplugin<ReactCompilerOptions, false>((options) => ({
  name: "goatly:react-compiler",
  enforce: "pre",
  transform: {
    filter: { id: { include: options.id ?? /\.(m|c)?[jt]sx?(\?.*)?$/, exclude: /^\0/ } },
    handler(code, id) {
      const file = id.split("?")[0]!
      if (options.include && !options.include(file)) return null
      const { isServer, sourcemap } = buildOf(this)
      try {
        return options.transform(code, file, isServer, sourcemap)
      } catch (e) {
        this.error(e as any)
      }
    },
  },
}))
