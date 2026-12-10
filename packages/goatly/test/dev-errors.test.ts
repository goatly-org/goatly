import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { actionsFor, freshState } from "./helpers"
import { store } from "../src/node/redux"
import { reporter } from "../src/node/reporter"
import { buildSchema } from "../src/node/schema"
import { compileFiles } from "../src/node/query/compile"
import { codeFrame, sourceFrame } from "../src/node/develop/dev-errors"
import { slash } from "../src/node/utils/paths"

/** Vite's overlay shows a frame only when it matches this (vite/dist/client/client.mjs) */
const VITE_CODEFRAME_RE = /^(?:>?\s*\d+\s+\|.*|\s+\|\s*\^.*)\r?\n/gm

describe("codeFrame", () => {
  const source = ["one", "two", "\tthree()", "four", "five", "six"].join("\n")

  it("shows the lines around the error with a caret below its column", () => {
    expect(codeFrame(source, 3, 3)).toBe(
      ["1 | one", "2 | two", "3 | \tthree()", "  | \t ^", "4 | four", "5 | five", ""].join("\n"),
    )
  })

  it("is a frame Vite's overlay shows, also with line numbers of different widths", () => {
    const long = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\r\n")
    for (const frame of [codeFrame(source, 1, 1), codeFrame(long, 9, 2)]) {
      VITE_CODEFRAME_RE.lastIndex = 0
      expect(VITE_CODEFRAME_RE.test(frame)).toBe(true)
      // (every line is a frame line: the overlay takes those out of the message)
      expect(frame.replace(VITE_CODEFRAME_RE, "")).toBe("")
    }
    expect(codeFrame(long, 9, 2)).toContain("9  | line 9\n   |  ^\n10 | line 10\n")
  })

  it("is empty for a line the source does not have", () => {
    expect(codeFrame(source, 7, 1)).toBe("")
  })
})

describe("sourceFrame", () => {
  const source = ["one", "two", "\tthree.four()", "five", "six", "seven"].join("\r\n")

  it("shows the place, the lines around the error and its token underlined, like oxc", () => {
    expect(sourceFrame(source, 3, 2, "src/a.ts:3:2")).toBe(
      [
        "   ╭─[src/a.ts:3:2]",
        " 1 │ one",
        " 2 │ two",
        " 3 │ \tthree.four()",
        "   · \t─────",
        " 4 │ five",
        " 5 │ six",
        "   ╰────",
        "",
      ].join("\n"),
    )
  })

  it("underlines one character that is not of a name, and aligns wider line numbers", () => {
    const long = Array.from({ length: 12 }, (_, i) => `line(${i + 1})`).join("\n")
    expect(sourceFrame(long, 10, 5, "a.ts:10:5")).toBe(
      [
        "    ╭─[a.ts:10:5]",
        "  8 │ line(8)",
        "  9 │ line(9)",
        " 10 │ line(10)",
        "    ·     ─",
        " 11 │ line(11)",
        " 12 │ line(12)",
        "    ╰────",
        "",
      ].join("\n"),
    )
  })

  it("is empty for a line the source does not have", () => {
    expect(sourceFrame(source, 9, 1, "a.ts:9:1")).toBe("")
  })
})

describe("query problems", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "goatly-query-problems-")))
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
  beforeEach(() => {
    freshState()
    store.dispatch({ type: "SET_PROGRAM", payload: { directory: root } } as any)
    vi.spyOn(reporter, "panicOnBuild").mockImplementation((() => {}) as any)
  })
  afterEach(() => vi.restoreAllMocks())

  const write = (name: string, code: string) => {
    const file = path.join(root, name)
    fs.writeFileSync(file, code)
    return file
  }

  it("have the place of each error in the file", async () => {
    await actionsFor("src").createNode({
      id: "a",
      parent: null,
      children: [],
      internal: { type: "Post", contentDigest: "a" },
    })
    await buildSchema()
    const tag = write(
      "tag.js",
      `import { graphql } from "gatsby"
export const Header = () => null
export const q = graphql\`
  query Header {
    allPost { nosuch }
  }
\`
`,
    )
    // (gql.tada's form, on one line: the column counts from the query's start)
    const call = write(
      "call.ts",
      `import { graphql } from "gatsby"\nexport const q = graphql("query Call { post { id other } }")\n`,
    )
    const syntax = write("syntax.js", `const q = graphql\`\n  query Syntax {\n    site {\n\`\n`)
    const result = await compileFiles([tag, call, syntax], [tag, call])
    expect(result.errors).toBe(3)
    expect(result.problems).toEqual([
      {
        file: syntax,
        message: "GraphQL syntax error: Syntax Error: Expected Name, found <EOF>.",
        line: 4,
        column: 1,
      },
      {
        file: tag,
        message: 'Cannot query field "nosuch" on type "PostConnection".',
        line: 5,
        column: 15,
      },
      { file: call, message: 'Cannot query field "other" on type "Post".', line: 2, column: 50 },
    ])
  })

  it("are where the error is: in a fragment's file, and in a file with CRLF line ends", async () => {
    await actionsFor("src").createNode({
      id: "a",
      parent: null,
      children: [],
      internal: { type: "Post", contentDigest: "a" },
    })
    await buildSchema()
    const fragmentFile = (field: string) =>
      `import { graphql } from "gatsby"\n\n\nexport const f = graphql\`\n  fragment PostParts on Post {\n    ${field}\n  }\n\`\n`
    const fragment = write("fragment.js", fragmentFile("id"))
    const page = write(
      "page.js",
      `import { graphql } from "gatsby"\nexport default () => null\nexport const query = graphql\`{ post { id ...PostParts } }\`\n`,
    )
    const crlf = write(
      "crlf.js",
      `import { graphql } from "gatsby"\r\nexport const q = graphql\`query Crlf { other\r\n  post { id } }\`\r\n`,
    )
    actionsFor("site", "createPages").createPage({ path: "/page/", component: page })
    await compileFiles([fragment, page], [page])
    const good = store.getState().components.get(slash(page))!.query
    expect(good).toContain("post")

    fs.writeFileSync(fragment, fragmentFile("nosuch"))
    const result = await compileFiles([fragment, page, crlf], [page, crlf])
    expect(result.problems).toEqual([
      // (not at the page's query, which the fragment breaks)
      {
        file: fragment,
        message: 'Cannot query field "nosuch" on type "Post".',
        line: 6,
        column: 5,
        queryFile: page,
      },
      // (the text of the query has LF line ends: it is not in the file as is)
      { file: crlf, message: 'Cannot query field "other" on type "Query".', line: 2, column: 39 },
    ])
    // the page keeps its last good query: the error is in what it uses
    expect(store.getState().components.get(slash(page))!.query).toBe(good)
  })

  it("keep the last good page query of a component with an error", async () => {
    await actionsFor("src").createNode({
      id: "a",
      parent: null,
      children: [],
      internal: { type: "Post", contentDigest: "a" },
    })
    await buildSchema()
    const template = (fields: string) =>
      `import { graphql } from "gatsby"\nexport default () => null\nexport const query = graphql\`query Tpl { allPost { ${fields} } }\`\n`
    const tpl = write("tpl.js", template("totalCount"))
    const other = write("other.js", template("totalCount").replace("Tpl", "Other"))
    actionsFor("site", "createPages").createPage({ path: "/tpl/", component: tpl })
    actionsFor("site", "createPages").createPage({ path: "/other/", component: other })
    const queryOf = (file: string) => store.getState().components.get(slash(file))!.query
    await compileFiles([tpl, other], [tpl, other])
    expect(queryOf(tpl)).toContain("totalCount")

    // an invalid field, and then a GraphQL syntax error: the last good query stays
    fs.writeFileSync(tpl, template("totalCount nosuch"))
    // (another component's query that is simply gone is gone)
    fs.writeFileSync(other, "export default () => null\n")
    let result = await compileFiles([tpl, other], [tpl, other])
    expect(result.errors).toBe(1)
    expect(queryOf(tpl)).toContain("totalCount")
    expect(queryOf(tpl)).not.toContain("nosuch")
    expect(queryOf(other)).toBe("")
    fs.writeFileSync(tpl, template("totalCount {"))
    result = await compileFiles([tpl, other], [tpl, other])
    expect(result.errors).toBe(1)
    expect(queryOf(tpl)).toContain("totalCount")

    // fixed: the new query
    fs.writeFileSync(tpl, template("nodes { id }"))
    result = await compileFiles([tpl, other], [tpl, other])
    expect(result.errors).toBe(0)
    expect(queryOf(tpl)).toContain("nodes")
  })
})
