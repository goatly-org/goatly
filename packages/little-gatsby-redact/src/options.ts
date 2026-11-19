import type { RedactFeatures, RedactPreset } from "@tanstack/redact/vite"

/** Features of Redact's Vite plugin (`redact.features` in gatsby-config). */
export const REDACT_FEATURES = [
  "activity",
  "fragmentRefs",
  "viewTransitions",
  "portal",
  "context",
  "suspense",
  "memo",
  "forwardRef",
  "lazy",
  "classComponents",
  "hydration",
] as const

/** Problems of the options of `redact()` (empty when they are valid). */
export function validateRedactOptions(value: unknown): string[] {
  if (value === undefined) return []
  if (!value || typeof value !== "object" || Array.isArray(value))
    return ['"redact" must be an object: { preset?: "full" | "nano", features?: { … } }']
  const problems: string[] = []
  const { preset, features, ...rest } = value as Record<string, unknown>
  for (const key of Object.keys(rest)) problems.push(`unknown key "redact.${key}"`)
  if (preset !== undefined && preset !== "full" && preset !== "nano")
    problems.push(`"redact.preset" must be "full" or "nano", not ${JSON.stringify(preset)}`)
  if (features !== undefined) {
    if (!features || typeof features !== "object" || Array.isArray(features))
      problems.push('"redact.features" must be an object of booleans')
    else
      for (const [key, enabled] of Object.entries(features)) {
        if (!(REDACT_FEATURES as readonly string[]).includes(key))
          problems.push(
            `unknown feature "redact.features.${key}" (features: ${REDACT_FEATURES.join(", ")})`,
          )
        else if (typeof enabled !== "boolean")
          problems.push(`"redact.features.${key}" must be true or false`)
      }
  }
  return problems
}

/** Options of `redact()`: Redact's Vite plugin options that sites can set. */
export interface RedactOptions {
  /** `"full"` (default): every stable React feature. `"nano"`: opt in to features. */
  preset?: RedactPreset
  /** Features to add to or remove from the preset (browser bundle only). */
  features?: RedactFeatures
}

/**
 * Features the little-gatsby runtime itself depends on, so they are always on: hydration of the
 * server-rendered pages, contexts (router, static queries, plugin wrappers) and portals (the
 * `Head` export is rendered into a detached element and synced into `document.head`).
 */
export const REQUIRED_REDACT_FEATURES = { hydration: true, context: true, portal: true } as const
