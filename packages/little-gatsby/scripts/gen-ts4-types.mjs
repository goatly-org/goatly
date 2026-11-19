// The type definitions for TypeScript < 5.0 (package.json maps it to dist/types-ts4/): the ones of
// types/, with types/graphql-tada.ts4.d.ts instead of the gql.tada based types/graphql-tada.d.ts,
// whose (vendored) gql.tada types need TypeScript 5. Run by `pnpm build`.
import fs from "node:fs"
import path from "node:path"

const pkgDir = path.resolve(import.meta.dirname, "..")
const typesDir = path.join(pkgDir, "types")
const outDir = path.join(pkgDir, "dist/types-ts4")

fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })
for (const file of fs.readdirSync(typesDir)) {
  if (!file.endsWith(".d.ts") || file.startsWith("graphql-tada")) continue
  fs.copyFileSync(path.join(typesDir, file), path.join(outDir, file))
}
fs.copyFileSync(
  path.join(typesDir, "graphql-tada.ts4.d.ts"),
  path.join(outDir, "graphql-tada.d.ts"),
)
