import { describe, expect, it } from "vitest"
import { badges, categoryOf, countCodeLines, moreComplex, report, warnings } from "../metrics.mjs"

const fn = (name: string, complexity: number, line = 1) => ({
  file: "packages/goatly/src/a.ts",
  line,
  name,
  complexity,
})
const metrics = {
  bundle: { raw: 250_000, gzip: 80 * 1024 },
  lines: { core: 30_000, packages: 15_000, tests: 45_000 },
  functions: 1_000,
  complex: [fn("a", 30), fn("(anonymous)", 25), fn("(anonymous)", 22)],
}

it("sorts the files into core, packages and tests", () => {
  const categories = {
    "packages/goatly/src/node/cache.ts": "core",
    "packages/goatly/bin/goatly.js": "core",
    "packages/goatly-mdx/gatsby-node.js": "packages",
    "packages/goatly-image/native/src/pipeline.rs": "packages",
    "packages/goatly/test/helpers.ts": "tests",
    "scripts/test/ci.test.ts": "tests",
    "packages/goatly/test/fixtures/react18/gatsby-node.mjs": undefined,
    "packages/goatly/types/index.d.ts": undefined,
    "packages/goatly/tsdown.config.ts": undefined,
    "packages/goatly/README.md": undefined,
    "scripts/version.mjs": undefined,
  }
  for (const [file, category] of Object.entries(categories)) {
    expect(categoryOf(file), file).toBe(category)
  }
})

it("counts the lines with code", () => {
  const text = `// a comment
/* one line */
/**
 * a block

 */
const a = 1 // counted

/* before */ const b = 2
const url = "https://goatlyjs.org/*"
`
  expect(countCodeLines(text)).toBe(3)
})

describe("moreComplex", () => {
  it("finds new functions and those that grew, not the ones that only moved", () => {
    const head = [fn("a", 31), fn("b", 21), fn("(anonymous)", 25, 9), fn("(anonymous)", 22, 5)]
    expect(moreComplex(metrics.complex, head)).toEqual([
      { ...fn("a", 31), was: 30 },
      { ...fn("b", 21), was: undefined },
    ])
  })

  it("finds nothing when functions got simpler or were removed", () => {
    expect(moreComplex(metrics.complex, [fn("a", 29), fn("(anonymous)", 22)])).toEqual([])
  })
})

it("warns about a larger bundle and more complex functions only", () => {
  expect(warnings(metrics, metrics)).toEqual([])
  const smallGrowth = { ...metrics, bundle: { raw: 0, gzip: 80 * 1024 + 500 } }
  expect(warnings(smallGrowth, metrics)).toEqual([])
  const worse = {
    ...metrics,
    bundle: { raw: 0, gzip: 82 * 1024 },
    complex: [fn("a", 31, 7)],
  }
  expect(warnings(worse, metrics)).toEqual([
    "::warning title=Bundle size::The first-load JavaScript of examples/blog grows by 2.0 kB (gzip), to 82.0 kB",
    "::warning file=packages/goatly/src/a.ts,line=7,title=Complexity::a has a complexity of 31, up from 30 (limit: 20). Consider splitting it.",
  ])
})

it("reports the change since the base", () => {
  const head = { ...metrics, lines: { ...metrics.lines, core: 29_990, tests: 45_100 } }
  const text = report(head, metrics)
  expect(text).toContain("| Core code, `goatly` (lines) | 30,000 | 29,990 | −10 |")
  expect(text).toContain("| Test code (lines) | 45,000 | 45,100 | +100 |")
  expect(text).toContain("| First-load JavaScript (gzip) | 80.0 kB | 80.0 kB | – |")
  expect(text).not.toContain("###")
})

it("writes badges for shields.io", () => {
  expect(badges(metrics)).toEqual({
    "bundle-size.json": {
      schemaVersion: 1,
      label: "first-load JS with React",
      message: "80.0 kB gzip",
      color: "blue",
    },
    "core-code.json": {
      schemaVersion: 1,
      label: "core code",
      message: "30.0k lines",
      color: "blue",
    },
    "test-code.json": {
      schemaVersion: 1,
      label: "test code",
      message: "45.0k lines",
      color: "blue",
    },
    "complexity.json": {
      schemaVersion: 1,
      label: "complex functions",
      message: "3 of 1,000",
      color: "green",
    },
  })
})
