import path from "node:path"

/** a path with forward slashes (as Vite's module ids and URLs have them) */
export function slash(file: string): string {
  return file.split(path.sep).join("/")
}
