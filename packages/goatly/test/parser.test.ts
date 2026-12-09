import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { parseSync as viteParseSync, Visitor } from "vite"
import { parseSync, walk } from "../src/node/utils/parser"

const require = createRequire(import.meta.url)

describe("parser (oxc, from the rolldown that Vite runs)", () => {
  it("parses as Vite's parseSync", () => {
    const code = `import a from "a"\nexport const b = () => require(\`c\`)\nexports.d = 1`
    for (const options of [
      { lang: "ts" as const },
      { lang: "js" as const, sourceType: "commonjs" as const },
    ]) {
      const ours = parseSync("a.ts", code, options)
      const vite = viteParseSync("a.ts", code, options)
      expect(ours.program).toEqual(vite.program)
      expect(ours.module).toEqual(vite.module)
      expect(ours.errors).toEqual(vite.errors)
    }
  })

  it("walks nodes in the order of oxc's Visitor, with enter and exit callbacks", () => {
    const code = `
      const [, a = /x/g, ...rest] = [1, , 2n]
      function f(require: (id: string) => unknown) { return require("x") }
      class C { m() { try { (() => require("y"))() } catch (e) {} } }
      export default <div title={\`t\${a}\`}>{rest}</div>
    `
    const { program } = parseSync("a.tsx", code, { lang: "tsx" })
    const types = [
      "FunctionDeclaration",
      "ArrowFunctionExpression",
      "CallExpression",
      "CatchClause",
      "VariableDeclarator",
      "Literal",
      "JSXElement",
      "TemplateLiteral",
      "TSFunctionType",
    ]
    const record = (log: string[]) =>
      Object.fromEntries(
        types.flatMap((t) => [
          [t, (n: any) => log.push(`${t}@${n.start}`)],
          [`${t}:exit`, (n: any) => log.push(`/${t}@${n.start}`)],
        ]),
      )
    const ours: string[] = []
    const oxc: string[] = []
    walk(program, record(ours))
    new Visitor(record(oxc)).visit(program)
    expect(ours.length).toBeGreaterThan(20)
    expect(ours).toEqual(oxc)
  })

  // query workers parse (plugin API files) and must not load vite (src/node/bootstrap.ts)
  it("loads neither vite nor a parser package of its own, as query workers do", () => {
    const dist = new URL("../dist/node/", import.meta.url).href
    const script = `
      import module from "node:module"
      const urls = []
      // the modules that are loaded (not just resolved: the parser resolves vite/package.json to
      // find vite's rolldown, and Node 24's resolve hooks also see require.resolve)
      module.registerHooks({ load(url, c, next) { urls.push(url); return next(url, c) } })
      await import(${JSON.stringify(`${dist}bootstrap.js`)})
      await import(${JSON.stringify(`${dist}build/render-worker.js`)})
      const { getStaticExports } = await import(${JSON.stringify(`${dist}plugins/static-exports.js`)})
      if (getStaticExports("a.js", "exports.onRenderBody = () => {}").join() !== "onRenderBody")
        throw new Error("not parsed")
      console.log(JSON.stringify(urls))
    `
    // (the built package – run `pnpm build` first)
    const urls: string[] = JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8",
        stdio: "pipe",
      }),
    )
    const viteRolldownUtils = createRequire(require.resolve("vite/package.json")).resolve(
      "rolldown/utils",
    )
    expect(urls).toContain(pathToFileURL(viteRolldownUtils).href)
    expect(urls.filter((url) => /\/node_modules\/(vite|oxc-parser)\//.test(url))).toEqual([])
  })
})
