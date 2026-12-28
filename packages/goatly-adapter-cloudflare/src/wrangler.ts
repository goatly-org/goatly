import fs from "node:fs"
import path from "node:path"

const CONFIG_FILES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml", "cloudflare.config.ts"]

/** Settings of Workers that the output of the build needs and the site's configuration lacks. */
export function missingSettings(
  directory: string,
  needs: { notFoundPage: boolean; dropSlash: boolean; prefix: string },
): { file: string; settings: string[] } | undefined {
  const file = CONFIG_FILES.find((name) => fs.existsSync(path.join(directory, name)))
  if (!file) return undefined
  const text = fs.readFileSync(path.join(directory, file), "utf8")
  // (a Pages project's configuration: Pages has none of these settings)
  if (/pages_build_output_dir/.test(text)) return undefined
  const settings: string[] = []
  // only whether a setting is there: its value may be different on purpose
  const need = (name: string, value: string) => {
    const camelCase = name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase())
    if (!text.includes(name) && !text.includes(camelCase)) settings.push(`${name} = "${value}"`)
  }
  if (needs.notFoundPage) need("not_found_handling", "404-page")
  if (needs.dropSlash) need("html_handling", "drop-trailing-slash")
  if (needs.prefix) need("base_path", needs.prefix)
  return settings.length ? { file, settings } : undefined
}
