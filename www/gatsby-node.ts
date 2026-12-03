import fs from "node:fs"
import path from "node:path"
import type { GatsbyNode } from "gatsby"

const favicons = path.join(import.meta.dirname, "..", "assets", "brand", "favicon")
const staticDir = path.join(import.meta.dirname, "static")

// The favicons need fixed URLs (/favicon.ico, …), so they are copied from the brand assets into
// static/ instead of being imported. The png/ subfolder is left out (see its README).
export const onPreBootstrap: GatsbyNode["onPreBootstrap"] = () => {
  fs.mkdirSync(staticDir, { recursive: true })
  for (const entry of fs.readdirSync(favicons, { withFileTypes: true })) {
    if (entry.isFile() && entry.name !== "README.md") {
      fs.copyFileSync(path.join(favicons, entry.name), path.join(staticDir, entry.name))
    }
  }
}
