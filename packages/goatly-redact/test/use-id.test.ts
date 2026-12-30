import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { coreDir, fixture } from "./e2e-helpers"
import { patchRedactFile } from "../src/redact-patches"
import { redactFiles } from "../src/specifiers"

/**
 * The use-id patch (src/redact-patches/use-id.ts): Redact's server writes the ids React 19 writes,
 * which follow the tree, for the same elements.
 */

/** a tree with useId in arrays, nested arrays, iterables, fragments, providers, memo and Suspense */
function tree(L: any) {
  const h = L.createElement
  function Id({ n = 1 }: { n?: number }) {
    const ids: string[] = []
    for (let i = 0; i < n; i++) ids.push(L.useId())
    return h("i", { "data-id": ids.join(" ") })
  }
  function Wrap({ children }: { children?: unknown }) {
    return h("b", { "data-id": L.useId() }, children)
  }
  function List({ k }: { k: number }) {
    return Array.from({ length: k }, (_, i) => h(Id, { key: i }))
  }
  const Ctx = L.createContext(0)
  const Memo = L.memo(Id)
  return h(
    "div",
    null,
    h(Id),
    h(Id, { n: 3 }),
    h(Wrap, null, h(Id), [
      h(Id, { key: 1 }),
      [h(Id, { key: 2 }), null, "x", h(Wrap, { key: 3 }, h(List, { k: 12 }))],
    ]),
    h(L.Fragment, null, h(Id), h(Ctx.Provider, { value: 1 }, h(Memo), h(Id))),
    h(L.Suspense, { fallback: null }, h(Wrap, null, h(Id, { n: 2 }))),
    // (an unnamed ViewTransition takes an id for its name; not in every version of React 19)
    ...(L.ViewTransition
      ? [
          h(L.ViewTransition, { key: "v1" }, h(Id), h(Wrap, null, h(Id))),
          h(L.ViewTransition, { key: "v2", name: "auto" }, h(Id)),
          h(L.ViewTransition, { key: "v3", name: "hero" }, h(Id)),
        ]
      : []),
    new Set([h(Id, { key: "s1" }), h(Id, { key: "s2" })]),
  )
}

const ids = (html: string) => [...html.matchAll(/data-id="([^"]*)"/g)].map((m) => m[1])

describe("the use-id patch", () => {
  let dir: string
  beforeAll(() => {
    // a patched copy of Redact (the patches apply to files in a @tanstack/redact directory)
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-redact-use-id-"))
    const source = path.resolve(redactFiles(fixture).get("@tanstack/redact")!, "../../..")
    const copy = path.join(dir, "node_modules/@tanstack/redact")
    fs.cpSync(source, copy, { recursive: true })
    for (const file of fs.readdirSync(path.join(copy, "dist"), { recursive: true }) as string[]) {
      if (!file.endsWith(".js")) continue
      const abs = path.join(copy, "dist", file)
      const patched = patchRedactFile(abs, fs.readFileSync(abs, "utf8"), (message) => {
        throw new Error(message)
      })
      if (patched !== undefined) fs.writeFileSync(abs, patched)
    }
  })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  it("makes Redact's server write React 19's ids", async () => {
    const redact = path.join(dir, "node_modules/@tanstack/redact/dist")
    const R = await import(pathToFileURL(path.join(redact, "react/index.js")).href)
    const { renderToString } = await import(
      pathToFileURL(path.join(redact, "server/index.js")).href
    )
    const require = createRequire(path.join(coreDir, "package.json"))
    const React = require("react")
    const ReactDOMServer = require("react-dom/server")
    expect(React.version).toMatch(/^19\./)

    const expected = ids(ReactDOMServer.renderToString(tree(React)))
    expect(expected.length).toBeGreaterThan(20)
    expect(ids(renderToString(tree(R)))).toEqual(expected)
  })
})
