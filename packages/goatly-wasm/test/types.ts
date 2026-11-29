// Type-checked only (pnpm typecheck): the hand-written types/index.d.ts describe src/index.ts.
import * as impl from "../src/index"
import type * as decl from "../types/index"

export const implementsTypes: typeof decl = impl
export const typesDescribe: typeof impl = {} as typeof decl
