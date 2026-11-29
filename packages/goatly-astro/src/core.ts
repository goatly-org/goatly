import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"

/** `goatly/node` of the site's installation */
export type Core = typeof import("goatly/node")

/** the host API of goatly this package is written against (`host.HOST_API_VERSION`) */
const HOST_API_VERSION = 1

export interface CoreInstallation {
  /** the name the site installed goatly under: "gatsby" (the drop-in alias) or "goatly" */
  name: string
  version: string
  /** absolute path of its `node` entry */
  nodeEntry: string
  /** absolute directory of its browser runtime modules (`link.js`, `router/index.js`, …) */
  runtimeDir: string
}

/**
 * goatly as the site installed it: as `gatsby` (the drop-in alias, `"gatsby": "npm:goatly@…"`) or
 * as `goatly`. A `gatsby` that is Gatsby itself is not it.
 */
export function findCore(root: string): CoreInstallation | undefined {
  const require = createRequire(path.join(root, "package.json"))
  for (const name of ["gatsby", "goatly"]) {
    try {
      const manifest = JSON.parse(fs.readFileSync(require.resolve(`${name}/package.json`), "utf8"))
      if (manifest.name !== "goatly") continue
      return {
        name,
        version: String(manifest.version),
        nodeEntry: require.resolve(`${name}/node`),
        // (through the package's exports, not its layout)
        runtimeDir: path.dirname(require.resolve(`${name}/runtime/link`)),
      }
    } catch {
      // not installed under this name
    }
  }
  return undefined
}

export class CoreNotFoundError extends Error {
  constructor(root: string) {
    super(
      `@goatly/astro: goatly is not installed in ${root}. Install it under the name "gatsby" ` +
        '(`npm install gatsby@npm:goatly`, see the goatly README "Setup") or as "goatly".',
    )
    this.name = "CoreNotFoundError"
  }
}

/** Loads the site's goatly. One instance per process: it holds the data layer. */
export async function loadCore(installation: CoreInstallation): Promise<Core> {
  const core = (await import(pathToFileURL(installation.nodeEntry).href)) as Core
  const version = core.host?.HOST_API_VERSION
  if (version !== HOST_API_VERSION)
    throw new Error(
      version === undefined
        ? `@goatly/astro: goatly ${installation.version} cannot be hosted (it has no host API). Update goatly.`
        : `@goatly/astro: goatly ${installation.version} has host API ${version}, this version of @goatly/astro needs ${HOST_API_VERSION}. Update both to matching versions.`,
    )
  return core
}
