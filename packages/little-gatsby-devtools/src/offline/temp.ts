import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Private temporary directories (archives are extracted into one): `<tmp>/lg-devtools-XXXXXX`,
// removed on close and on exit.

export const TEMP_PREFIX = "lg-devtools-"

export function makeTempDir(base = os.tmpdir()): string {
  return fs.mkdtempSync(path.join(base, TEMP_PREFIX))
}

/** removes a temp dir made by makeTempDir (anything else is left alone); never throws */
export function removeTempDir(dir: string): boolean {
  if (!path.basename(dir).startsWith(TEMP_PREFIX)) return false
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    return true
  } catch {
    return false
  }
}
