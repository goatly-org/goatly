import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { deleteCacheData } from "../src/node/cache-layout"
import {
  coreUtilsStorage,
  findCoreUtils,
  lookupPackage,
  parseCoreUtilsStorage,
} from "../src/node/compat/core-utils-storage"
import { blogDir } from "./no-lmdb-fixture"

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-core-utils-storage-")))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

function writePackage(dir: string, pkg: Record<string, unknown>, files: string[] = []) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg))
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), "")
  }
}

/** a gatsby-core-utils of `version`: 3.8 and later have utils/get-lmdb and depend on lmdb */
function coreUtils(dir: string, version: string, kind: "lmdb" | "get-lmdb-only" | "old" = "lmdb") {
  writePackage(
    dir,
    {
      name: "gatsby-core-utils",
      version,
      dependencies: kind === "lmdb" ? { lmdb: "2.5.3", "fs-extra": "^11" } : { "fs-extra": "^11" },
    },
    kind === "old" ? ["dist/index.js"] : ["dist/index.js", "dist/utils/get-lmdb.js"],
  )
}

const stub = (dir: string) => writePackage(dir, { name: "@goatly/no-lmdb", version: "0.1.1" })
const realLmdb = (dir: string, version = "2.5.3") => writePackage(dir, { name: "lmdb", version })

function link(target: string, at: string) {
  fs.mkdirSync(path.dirname(at), { recursive: true })
  fs.symlinkSync(target, at, "junction")
}

/** the copies as `version → lmdb`, by path relative to `root` */
function summary(root: string, site = root) {
  const found = findCoreUtils(site)
  return {
    ...found,
    copies: found.copies
      .map((c) => ({
        path: path.relative(root, c.dir).replaceAll("\\", "/"),
        version: c.version,
        usesLmdb: c.usesLmdb,
        declaresLmdb: c.declaresLmdb,
        lmdb: c.lmdb && {
          name: c.lmdb.name,
          version: c.lmdb.version,
          path: path.relative(root, c.lmdb.dir).replaceAll("\\", "/"),
        },
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  }
}

describe("GOATLY_CORE_UTILS_STORAGE", () => {
  it("is sqlite by default, lmdb when asked, and invalid otherwise", () => {
    for (const value of [undefined, "", " sqlite ", "SQLite"])
      expect(coreUtilsStorage({ GOATLY_CORE_UTILS_STORAGE: value }), String(value)).toBe("sqlite")
    for (const value of ["lmdb", " LMDB "])
      expect(coreUtilsStorage({ GOATLY_CORE_UTILS_STORAGE: value }), value).toBe("lmdb")
    for (const value of ["true", "1", "off", "lmbd"]) {
      expect(parseCoreUtilsStorage(value)).toBeUndefined()
      let error: any
      try {
        coreUtilsStorage({ GOATLY_CORE_UTILS_STORAGE: value })
      } catch (e) {
        error = e
      }
      expect(error?.message).toBe(
        `GOATLY_CORE_UTILS_STORAGE is "${value}": use "sqlite" (goatly's SQLite store, the default) or "lmdb" (gatsby-core-utils uses the lmdb package, as under Gatsby; Node.js only).`,
      )
      expect(error.code).toBe("GOATLY_CORE_UTILS_STORAGE_INVALID")
    }
  })
})

describe("findCoreUtils", () => {
  it("finds npm's hoisted and nested copies, and what lmdb each of them gets", () => {
    const site = path.join(tmp, "npm")
    const nm = path.join(site, "node_modules")
    coreUtils(path.join(nm, "gatsby-core-utils"), "4.16.0")
    stub(path.join(nm, "lmdb"))
    // depth 1, with lmdb nested below it
    coreUtils(path.join(nm, "gatsby-source-datocms/node_modules/gatsby-core-utils"), "3.25.0")
    realLmdb(
      path.join(nm, "gatsby-source-datocms/node_modules/gatsby-core-utils/node_modules/lmdb"),
    )
    // depth 2, below a scoped package; a 2.15-style copy (get-lmdb, no lmdb dependency)
    coreUtils(
      path.join(nm, "@acme/gatsby-theme/node_modules/a/node_modules/gatsby-core-utils"),
      "2.15.0",
      "get-lmdb-only",
    )
    // before 3.8: no get-lmdb
    coreUtils(path.join(nm, "@acme/old/node_modules/gatsby-core-utils"), "1.10.0", "old")
    // another package at a gatsby-core-utils path
    writePackage(path.join(nm, "x/node_modules/gatsby-core-utils"), { name: "not-core-utils" })
    writePackage(path.join(nm, "x"), { name: "x" })

    expect(summary(site)).toEqual({
      nodeModules: true,
      truncated: false,
      copies: [
        {
          path: "node_modules/@acme/gatsby-theme/node_modules/a/node_modules/gatsby-core-utils",
          version: "2.15.0",
          usesLmdb: true,
          declaresLmdb: false,
          lmdb: { name: "@goatly/no-lmdb", version: "0.1.1", path: "node_modules/lmdb" },
        },
        {
          path: "node_modules/@acme/old/node_modules/gatsby-core-utils",
          version: "1.10.0",
          usesLmdb: false,
          declaresLmdb: false,
          lmdb: { name: "@goatly/no-lmdb", version: "0.1.1", path: "node_modules/lmdb" },
        },
        {
          path: "node_modules/gatsby-core-utils",
          version: "4.16.0",
          usesLmdb: true,
          declaresLmdb: true,
          lmdb: { name: "@goatly/no-lmdb", version: "0.1.1", path: "node_modules/lmdb" },
        },
        {
          path: "node_modules/gatsby-source-datocms/node_modules/gatsby-core-utils",
          version: "3.25.0",
          usesLmdb: true,
          declaresLmdb: true,
          lmdb: {
            name: "lmdb",
            version: "2.5.3",
            path: "node_modules/gatsby-source-datocms/node_modules/gatsby-core-utils/node_modules/lmdb",
          },
        },
      ],
    })
  })

  it("finds pnpm's and Bun's stores once, with the lmdb next to each copy", () => {
    const site = path.join(tmp, "pnpm")
    const nm = path.join(site, "node_modules")
    const stored = path.join(nm, ".pnpm/gatsby-core-utils@4.16.0/node_modules")
    coreUtils(path.join(stored, "gatsby-core-utils"), "4.16.0")
    stub(path.join(stored, "lmdb"))
    link(path.join(stored, "gatsby-core-utils"), path.join(nm, "gatsby-core-utils"))
    // a phantom lmdb in pnpm's hidden hoist is not what the copy gets
    realLmdb(path.join(nm, ".pnpm/node_modules/lmdb"))
    // other packages in the store are not looked into
    coreUtils(path.join(nm, ".pnpm/other@1.0.0/node_modules/gatsby-core-utils"), "9.9.9")
    const bun = path.join(tmp, "bun")
    coreUtils(
      path.join(bun, "node_modules/.bun/gatsby-core-utils@3.25.0/node_modules/gatsby-core-utils"),
      "3.25.0",
    )

    expect(summary(site).copies).toEqual([
      {
        path: "node_modules/.pnpm/gatsby-core-utils@4.16.0/node_modules/gatsby-core-utils",
        version: "4.16.0",
        usesLmdb: true,
        declaresLmdb: true,
        lmdb: {
          name: "@goatly/no-lmdb",
          version: "0.1.1",
          path: "node_modules/.pnpm/gatsby-core-utils@4.16.0/node_modules/lmdb",
        },
      },
    ])
    expect(summary(bun).copies).toEqual([
      {
        path: "node_modules/.bun/gatsby-core-utils@3.25.0/node_modules/gatsby-core-utils",
        version: "3.25.0",
        usesLmdb: true,
        declaresLmdb: true,
        lmdb: undefined,
      },
    ])
  })

  it("looks in the node_modules of a workspace root above the site", () => {
    const root = path.join(tmp, "workspace")
    const site = path.join(root, "packages", "site")
    fs.mkdirSync(path.join(site, "node_modules"), { recursive: true })
    coreUtils(path.join(root, "node_modules/gatsby-core-utils"), "4.16.0")
    realLmdb(path.join(root, "node_modules/lmdb"))
    expect(summary(root, site).copies).toEqual([
      {
        path: "node_modules/gatsby-core-utils",
        version: "4.16.0",
        usesLmdb: true,
        declaresLmdb: true,
        lmdb: { name: "lmdb", version: "2.5.3", path: "node_modules/lmdb" },
      },
    ])
  })

  it("never throws, and says when there is no node_modules", () => {
    expect(findCoreUtils(path.join(tmp, "missing"))).toEqual({
      copies: [],
      nodeModules: false,
      truncated: false,
    })
  })

  it("finds examples/blog's gatsby-core-utils and its lmdb", () => {
    const copy = findCoreUtils(blogDir).copies.find((c) => c.version === "4.16.0")
    expect(copy?.usesLmdb).toBe(true)
    expect(copy?.lmdb?.name).toBe("lmdb")
    expect(copy?.lmdb?.version).toBe("2.5.3")
  })

  it("looks packages up as Node's require does", () => {
    const dir = path.join(tmp, "lookup")
    realLmdb(path.join(dir, "node_modules/lmdb"), "3.0.0")
    writePackage(path.join(dir, "node_modules/a"), { name: "a" })
    expect(lookupPackage(path.join(dir, "node_modules/a"), "lmdb")).toEqual({
      name: "lmdb",
      version: "3.0.0",
      dir: path.join(dir, "node_modules/lmdb"),
    })
    expect(lookupPackage(path.join(dir, "node_modules/a"), "missing")).toBeUndefined()
  })
})

describe("deleteCacheData", () => {
  it("keeps the entries it is asked to keep", () => {
    const cacheDir = path.join(tmp, "delete", ".cache")
    const data = path.join(cacheDir, "data")
    const fill = () => {
      fs.mkdirSync(path.join(data, "gatsby-core-utils"), { recursive: true })
      fs.writeFileSync(path.join(data, "gatsby-core-utils", "data.mdb"), "x")
      fs.mkdirSync(path.join(data, "query-state"), { recursive: true })
      fs.writeFileSync(path.join(data, "gatsby-core-utils.sqlite"), "x")
    }
    fill()
    deleteCacheData(cacheDir, ["gatsby-core-utils"])
    expect(fs.readdirSync(data)).toEqual(["gatsby-core-utils"])
    expect(fs.existsSync(path.join(data, "gatsby-core-utils", "data.mdb"))).toBe(true)
    fill()
    deleteCacheData(cacheDir)
    expect(fs.existsSync(data)).toBe(false)
    // (no-ops)
    deleteCacheData(cacheDir)
    deleteCacheData(cacheDir, ["gatsby-core-utils"])
  })
})
