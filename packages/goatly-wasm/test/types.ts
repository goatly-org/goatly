// Type-checked only (pnpm typecheck): the hand-written types/index.d.ts describe src/index.ts.
import * as impl from "../src/index"
import type * as decl from "../types/index"

export const implementsTypes: typeof decl = impl
// (classes with private members are not assignable the other way: every export is declared)
type Undeclared = Exclude<keyof typeof impl, keyof typeof decl>
export const allDeclared: [Undeclared] extends [never] ? true : false = true
