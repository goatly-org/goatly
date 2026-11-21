import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Renderer, RendererFactory } from "little-gatsby/node"
import { validateRedactOptions, type RedactOptions } from "./options"
import { patchRedactFile, REDACT_PATCHES, redactFileFilter } from "./redact-patches"
import { REDACT_SPECIFIERS, redactFiles } from "./specifiers"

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

/** The version of the @tanstack/redact package an entry file belongs to. */
function redactVersion(entry: string): string {
  let dir = path.dirname(entry)
  while (dir !== path.dirname(dir)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
      if (pkg.name === "@tanstack/redact") return pkg.version
    } catch {}
    dir = path.dirname(dir)
  }
  return "?"
}

/**
 * The renderer `redact()` names in gatsby-config: TanStack Redact instead of react-dom, on the
 * server (SSR bundle, dev SSR, the Node code that imports React) and in the browser.
 * - Vite: Redact's own plugin for the browser bundle, React specifiers resolved to Redact for the
 *   server, little-gatsby-redact's patches of Redact (see vite.ts)
 * - Node hooks: React specifiers resolve to Redact (on Bun as modules), and Redact's files get the
 *   patches when Node or Bun loads them (dev SSR, dependencies the SSR bundle leaves external)
 * - runtime: the `Head` export in portal mode (runtime/shared.ts), rendering with Redact's server
 *   renderer (runtime/server.ts), hydration with Redact (runtime/client.ts)
 */
const createRedactRenderer: RendererFactory = (options, { root, reporter }): Renderer => {
  const problems = validateRedactOptions(options)
  if (problems.length)
    throw new Error(
      `Invalid options of the renderer "redact" (gatsby-config "renderer"):\n- ${problems.join("\n- ")}`,
    )
  const config = options as RedactOptions | undefined
  const { warn } = reporter
  // (fails here, at bootstrap, when Redact is not installed; registers a linked Redact checkout)
  const files = redactFiles(root, warn)
  const specifiers = Object.keys(REDACT_SPECIFIERS)
  return {
    name: "redact",
    runtime: {
      shared: runtimeModule("shared"),
      server: runtimeModule("server"),
      client: runtimeModule("client"),
    },
    // the head mode of runtime/shared.ts, a constant in the bundles of builds
    headMode: "portal",
    vite: async ({ isBuild }) => ({
      plugins: await (
        await import("./vite.js")
      ).redactVitePlugins({ isBuild, root, config, files, warn }),
      // one Redact instance, resolved from the site
      dedupe: ["@tanstack/redact"],
      // a plugin's `react` alias must not win over Redact
      ownedSpecifiers: specifiers,
    }),
    nodeHooks: {
      resolve: (specifier) =>
        Object.hasOwn(REDACT_SPECIFIERS, specifier) ? files.get(specifier) : undefined,
      specifiers,
      load: {
        // (after redactFiles: also covers a linked Redact checkout)
        filter: redactFileFilter(),
        transform: (file, code) => patchRedactFile(file, code, warn),
      },
    },
    // the Node hooks change what the SSR bundle's externals render: a new Redact version or other
    // patches render the pages again
    cacheKey: crypto
      .createHash("sha256")
      .update(`${ownVersion()}\0${redactVersion(files.get("@tanstack/redact")!)}\0`)
      .update(JSON.stringify(REDACT_PATCHES))
      .digest("hex"),
  }
}

export default createRedactRenderer
