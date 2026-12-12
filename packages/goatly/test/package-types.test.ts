import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"

const pkgDir = path.resolve(import.meta.dirname, "..")
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"))

/** the subpaths of `exports` that are modules (not the wildcards and package.json) */
const subpaths = Object.keys(pkg.exports).filter(
  (key) => key !== "." && !key.includes("*") && !key.endsWith(".json"),
)

/** an export of each module, whose type has to resolve */
const probes: Record<string, string> = {
  ".": "Link",
  "./graphql": "GraphQLString",
  "./node": "createContentDigest",
  "./reporter": "default",
  "./router": "navigate",
  // (re-exported from node.d.ts)
  "./utils": "createContentDigest",
}

describe("declaration files of the exports", () => {
  it("has them for every subpath, also in typesVersions (which moduleResolution node10 reads)", () => {
    for (const key of subpaths)
      expect(pkg.exports[key].types, key).toMatch(/^\.\/types\/[\w-]+\.d\.ts$/)
    expect(pkg.typesVersions).toEqual({
      "*": Object.fromEntries(subpaths.map((key) => [key.slice(2), [pkg.exports[key].types]])),
    })
    expect(Object.keys(probes).sort()).toEqual([".", ...subpaths].sort())
  })

  const dirs: string[] = []
  afterAll(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
  })

  // node10: TypeScript 5 uses it for `module: commonjs` (Gatsby sites' tsconfig) without a
  // moduleResolution; TypeScript 6 deprecates it, 7 removes it
  it.each([
    ["bundler", { module: "preserve", moduleResolution: "bundler" }],
    ["node10", { module: "commonjs", moduleResolution: "node10", ignoreDeprecations: "6.0" }],
  ])("resolves every subpath with moduleResolution %s (tsc)", (_, options) => {
    // inside the package (in its ignored .cache), so that react, @types/node etc. resolve
    const root = path.join(pkgDir, ".cache/type-tests")
    fs.mkdirSync(root, { recursive: true })
    const dir = fs.mkdtempSync(path.join(root, "exports-"))
    dirs.push(dir)
    fs.mkdirSync(path.join(dir, "node_modules"))
    fs.symlinkSync(pkgDir, path.join(dir, "node_modules/gatsby"), "junction")
    const tsconfig = {
      compilerOptions: {
        target: "ES2022",
        lib: ["ES2022", "DOM"],
        strict: true,
        noEmit: true,
        esModuleInterop: true,
        skipLibCheck: true,
        types: ["node"],
        ...options,
      },
      include: ["src"],
    }
    fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify(tsconfig))
    fs.mkdirSync(path.join(dir, "src"))
    fs.writeFileSync(
      path.join(dir, "src/index.ts"),
      // an unresolved import of the declaration files makes types any: any has every key
      `type Resolved<T> = "__notAKey" extends keyof T ? "unresolved" : "resolved"\n` +
        Object.entries(probes)
          .map(
            ([key, name], i) =>
              `import * as m${i} from "gatsby${key.slice(1)}"\n` +
              `export const r${i}: Resolved<typeof m${i}.${name}> = "resolved"\n`,
          )
          .join(""),
    )
    const tsc = path.join(pkgDir, "node_modules/typescript/bin/tsc")
    let errors = ""
    try {
      execFileSync(process.execPath, [tsc, "--noEmit", "-p", "."], {
        cwd: dir,
        encoding: "utf8",
        stdio: "pipe",
      })
    } catch (e: any) {
      // tsc did not run (rather than reporting errors)
      if (typeof e.stdout !== "string" || e.status == null) throw e
      errors = e.stdout
    }
    expect(errors).toBe("")
  })
})
