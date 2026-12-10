import crypto from "node:crypto"
import fs from "node:fs"
import { fileURLToPath } from "node:url"
import type { Renderer, RendererFactory } from "goatly/node"
import { validatePreactOptions, type PreactOptions } from "./options"
import { packageVersion, PREACT_SPECIFIERS, preactFiles } from "./specifiers"

const runtimeModule = (name: string) =>
  fileURLToPath(new URL(`./runtime/${name}.js`, import.meta.url))

const ownVersion = (): string => {
  try {
    const pkg = fileURLToPath(new URL("../package.json", import.meta.url))
    return JSON.parse(fs.readFileSync(pkg, "utf8")).version
  } catch {
    return "?"
  }
}

/**
 * The renderer `preact()` names in gatsby-config: Preact (preact/compat) instead of react-dom, on
 * the server (SSR bundle, develop's server rendering, the Node code that imports React) and in the
 * browser.
 * - Vite: React specifiers aliased to preact/compat, Prefresh for Fast Refresh (see vite.ts)
 * - Node hooks: React specifiers resolve to Preact's files (on Bun as modules)
 * - runtime: the `Head` export in portal mode (runtime/shared.ts), rendering with
 *   preact-render-to-string (runtime/server.ts), hydration with Preact (runtime/client.ts)
 */
const createPreactRenderer: RendererFactory = (options, { root }): Renderer => {
  const problems = validatePreactOptions(options)
  if (problems.length)
    throw new Error(
      `Invalid options of the renderer "preact" (gatsby-config "renderer"):\n- ${problems.join("\n- ")}`,
    )
  const config = options as PreactOptions | undefined
  // (fails here, at bootstrap, when Preact is not installed in the site)
  const files = preactFiles(root)
  const specifiers = Object.keys(PREACT_SPECIFIERS)
  const runtime = {
    shared: runtimeModule("shared"),
    server: runtimeModule("server"),
    client: runtimeModule("client"),
  }
  return {
    name: "preact",
    runtime,
    vite: async ({ isBuild }) => ({
      plugins: (await import("./vite.js")).preactVitePlugins({
        isBuild,
        root,
        config,
        runtime: { client: runtime.client, refresh: runtimeModule("refresh") },
      }),
      // one Preact, resolved from the site (also for preact-render-to-string's and Prefresh's
      // imports of it)
      dedupe: ["preact", "preact-render-to-string"],
      // a plugin's `react` alias must not win over Preact
      ownedSpecifiers: specifiers,
    }),
    nodeHooks: {
      resolve: (specifier) => files.get(specifier),
      specifiers: [...files.keys()],
    },
    // the Node hooks change what develop's externals render: another Preact renders the pages again
    cacheKey: crypto
      .createHash("sha256")
      .update(ownVersion())
      .update("\0")
      .update(packageVersion(files.get("preact")!, "preact"))
      .update("\0")
      .update(packageVersion(files.get("preact-render-to-string")!, "preact-render-to-string"))
      .digest("hex"),
  }
}

export default createPreactRenderer
