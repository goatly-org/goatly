import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
/** `dist/` (or `src/` when running from source in tests) */
const packageSrcRoot = path.resolve(here, "../..")
export const runtimeDir = path.join(packageSrcRoot, "runtime")
export const clientEntry = path.join(runtimeDir, "client-entry.js")
export const devErrorsEntry = path.join(runtimeDir, "dev-errors-entry.js")
export const ssrEntry = path.join(runtimeDir, "ssr.js")
export const runtimeIndex = path.join(runtimeDir, "index.js")
export const routerIndex = path.join(runtimeDir, "router", "index.js")
