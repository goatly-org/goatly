/** Options of `preact()`. */
export interface PreactOptions {
  /**
   * `gatsby develop` only: loads `preact/debug` in the browser – Preact's development warnings
   * (invalid hook calls, keys, nesting) and the Preact DevTools extension. Default: `false`.
   */
  debug?: boolean
  /**
   * `gatsby develop` only: loads `preact/devtools`, which connects the page to the Preact DevTools
   * browser extension (`debug: true` includes it). Default: `true`.
   */
  devtools?: boolean
}

const OPTIONS = ["debug", "devtools"] as const

/** Problems of the options of `preact()` (empty when they are valid). */
export function validatePreactOptions(value: unknown): string[] {
  if (value === undefined) return []
  if (!value || typeof value !== "object" || Array.isArray(value))
    return ['"preact" must be an object: { debug?: boolean, devtools?: boolean }']
  const problems: string[] = []
  for (const [key, option] of Object.entries(value)) {
    if (!(OPTIONS as readonly string[]).includes(key))
      problems.push(`unknown key "preact.${key}" (options: ${OPTIONS.join(", ")})`)
    else if (option !== undefined && typeof option !== "boolean")
      problems.push(`"preact.${key}" must be true or false`)
  }
  return problems
}
