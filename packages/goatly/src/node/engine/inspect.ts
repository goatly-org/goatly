import { createRequire } from "node:module"

const require = createRequire(import.meta.url)

/** graphql-js' `inspect` (its error messages show values with it) */
export const inspect: (value: unknown) => string = require("graphql/jsutils/inspect.js").inspect
