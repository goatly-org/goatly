/**
 * Environment variables of Gatsby that goatly supports, by their goatly name, mapped to the Gatsby
 * name that is read as well (so a site moved from Gatsby keeps working unchanged).
 *
 * The mapping goes one way only: the Gatsby names of these options are read, but goatly's own
 * options (`GOATLY_WORKERS`, `GOATLY_HEAP_LIMIT`, …) are never read as `GATSBY_*`.
 */
export const GATSBY_ENV_ALIASES = {
  GOATLY_ACTIVE_ENV: "GATSBY_ACTIVE_ENV",
  GOATLY_CPU_COUNT: "GATSBY_CPU_COUNT",
  GOATLY_VERBOSE: "GATSBY_VERBOSE",
  GOATLY_EXPERIMENTAL_ENABLE_REFRESH: "GATSBY_EXPERIMENTAL_ENABLE_REFRESH",
  ENABLE_GOATLY_REFRESH_ENDPOINT: "ENABLE_GATSBY_REFRESH_ENDPOINT",
} as const

export type GatsbyCompatEnvName = keyof typeof GATSBY_ENV_ALIASES

/**
 * The value of an option that Gatsby has too: the goatly name when it is set (and not empty),
 * otherwise the Gatsby name.
 */
export function compatEnv(
  name: GatsbyCompatEnvName,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const value = env[name]
  if (value !== undefined && value !== "") return value
  return env[GATSBY_ENV_ALIASES[name]]
}
