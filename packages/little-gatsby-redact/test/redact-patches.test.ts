import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, describe, expect, it, vi } from "vitest"
import { patchRedactFile, REDACT_PATCHES, redactPackageFile } from "../src/redact-patches"
import { redactFiles } from "../src/specifiers"
import { fixture, useRedactScript } from "./e2e-helpers"

const redactEntry = redactFiles(fixture).get("@tanstack/redact")!
const redactRoot = path.resolve(redactEntry, "../../..")
const hasBun = spawnSync("bun", ["--version"]).status === 0

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lg-redact-patches-"))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

/** renders with Redact through `react`/`react-dom/server`, after loading the Redact renderer */
const RENDER = `
${useRedactScript(fixture)}
const { createElement: h } = await import("react")
const { renderToString } = await import("react-dom/server")
console.log(renderToString(h("main", null,
  h("a", { href: "javascript:alert(1)" }),
  h("svg", null, h("stop", { stopColor: "red" }), h("use", { xlinkHref: "#a" })),
  h("p", { style: { "--n": 1, "--e": "" } }),
  h("script", { dangerouslySetInnerHTML: { __html: 'a="<!--"' } }),
)))
`

function expectPatchedMarkup(html: string) {
  expect(html).toContain("React has blocked a javascript: URL")
  expect(html).toContain('stop-color="red"')
  expect(html).toContain('xlink:href="#a"')
  expect(html).toContain('style="--n:1;"')
  expect(html).toContain('<script>a="<!--"</script>')
}

describe("little-gatsby-redact's patches of Redact", () => {
  it("all apply to the installed Redact", () => {
    const warn = vi.fn()
    for (const file of new Set(REDACT_PATCHES.map((p) => p.file))) {
      const abs = path.join(redactRoot, file)
      const code = fs.readFileSync(abs, "utf8")
      const out = patchRedactFile(abs, code, warn)!
      for (const patch of REDACT_PATCHES.filter((p) => p.file === file))
        for (const [, to] of patch.edits) expect(out, patch.name).toContain(to)
      expect(out).not.toContain("sourceMappingURL")
    }
    expect(warn).not.toHaveBeenCalled()
  })

  it("skip a patch whose code changed, with a warning, and keep the others", () => {
    const warn = vi.fn()
    const abs = path.join(redactRoot, "dist/server/escape.js")
    const code = fs
      .readFileSync(abs, "utf8")
      .replace("function escapeScript(value) {", "function escapeScript(value, other) {")
    const out = patchRedactFile(abs, code, warn)!
    expect(out).toContain("function escapeScript(value, other) {")
    expect(out).toContain("lgSanitizeURL") // another patch of the file still applies
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toMatch(
      /TanStack Redact 0\.3\.\d+: little-gatsby-redact could not apply its fix "<!-- in inline scripts/,
    )
  })

  it("of a group apply all or none: a changed file skips the group's patches of other files", () => {
    const group = REDACT_PATCHES.filter((p) => p.group === "document-metadata")
    const server = group.find((p) => p.file === "dist/server/walk.js")!
    const browser = group.find((p) => p.file === "dist/dom/reconcile.js")!
    const other = REDACT_PATCHES.find((p) => p.file === "dist/dom/reconcile.js" && !p.group)!
    // another Redact package whose server half of the document metadata fix does not apply
    const fake = path.join(tmp, "fake/node_modules/@tanstack/redact")
    fs.mkdirSync(fake, { recursive: true })
    fs.copyFileSync(path.join(redactRoot, "package.json"), path.join(fake, "package.json"))
    expect(JSON.parse(fs.readFileSync(path.join(fake, "package.json"), "utf8")).name).toBe(
      "@tanstack/redact",
    )
    fs.cpSync(path.join(redactRoot, "dist"), path.join(fake, "dist"), { recursive: true })
    const walk = path.join(fake, server.file)
    const [from] = server.edits[0]!
    const changed = from.replace(
      "function walk(node, opts) {",
      "function walk(node, opts, other) {",
    )
    expect(changed).not.toBe(from)
    fs.writeFileSync(walk, fs.readFileSync(walk, "utf8").replace(from, changed))
    const warn = vi.fn()
    const reconcile = path.join(fake, browser.file)
    const code = fs.readFileSync(reconcile, "utf8")
    // the browser half's own edits still match, but it is skipped with the group
    for (const [editFrom] of browser.edits) expect(code).toContain(editFrom)
    const out = patchRedactFile(reconcile, code, warn)!
    for (const [, to] of browser.edits) expect(out).not.toContain(to)
    // patches of the file outside the group still apply
    for (const [, to] of other.edits) expect(out).toContain(to)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain(
      `little-gatsby-redact could not apply its fix "${browser.name}" (another file of its group has changed)`,
    )
  })

  it("of a group apply for a Redact package below a directory named dist", () => {
    const browser = REDACT_PATCHES.find(
      (p) => p.group === "document-metadata" && p.file === "dist/dom/reconcile.js",
    )!
    // an unchanged Redact package, in a site below /…/dist/…
    const copy = path.join(tmp, "dist/site/node_modules/@tanstack/redact")
    fs.mkdirSync(copy, { recursive: true })
    fs.copyFileSync(path.join(redactRoot, "package.json"), path.join(copy, "package.json"))
    fs.cpSync(path.join(redactRoot, "dist"), path.join(copy, "dist"), { recursive: true })
    const warn = vi.fn()
    const reconcile = path.join(copy, browser.file)
    const out = patchRedactFile(reconcile, fs.readFileSync(reconcile, "utf8"), warn)!
    for (const [, to] of browser.edits) expect(out).toContain(to)
    expect(warn).not.toHaveBeenCalled()
  })

  it("recognize Redact's files", () => {
    expect(redactPackageFile("/x/node_modules/@tanstack/redact/dist/dom/dom.js?v=1a2b")).toBe(
      "dist/dom/dom.js",
    )
    expect(redactPackageFile("C:\\x\\node_modules\\@tanstack\\redact\\dist\\core\\a.js")).toBe(
      "dist/core/a.js",
    )
    expect(redactPackageFile("/x/node_modules/@tanstack/redact-other/dist/a.js")).toBeUndefined()
    expect(patchRedactFile("/x/node_modules/@tanstack/redact/dist/react/hooks.js", "x")).toBe(
      undefined,
    )
  })

  it("apply when Node loads Redact (dev SSR, Node code)", () => {
    const script = path.join(tmp, "render-node.mjs")
    fs.writeFileSync(script, RENDER)
    const run = spawnSync(process.execPath, [script], { cwd: fixture, encoding: "utf8" })
    expect(run.stderr).toBe("")
    expectPatchedMarkup(run.stdout)
  })

  it.runIf(hasBun)(
    "apply when Bun loads Redact, and ESM packages that import react get Redact",
    () => {
      const lib = path.join(tmp, "node_modules/esm-react-lib")
      fs.mkdirSync(lib, { recursive: true })
      fs.writeFileSync(
        path.join(lib, "package.json"),
        JSON.stringify({ name: "esm-react-lib", type: "module", main: "index.js" }),
      )
      fs.writeFileSync(
        path.join(lib, "index.js"),
        `import React, { useState } from "react"\nimport { jsx } from "react/jsx-runtime"\nexport const lib = { useState, version: React.version, jsx: typeof jsx }\n`,
      )
      const script = path.join(tmp, "render-bun.mjs")
      fs.writeFileSync(
        script,
        `${RENDER}
const { lib } = await import("esm-react-lib")
const redactModule = await import(${JSON.stringify(redactEntry)})
console.log(JSON.stringify({ same: lib.useState === redactModule.useState, version: lib.version, jsx: lib.jsx }))
`,
      )
      const run = spawnSync("bun", ["--bun", script], { cwd: fixture, encoding: "utf8" })
      expect(run.stderr).toBe("")
      expectPatchedMarkup(run.stdout)
      const last = JSON.parse(run.stdout.trim().split("\n").at(-1)!)
      expect(last).toEqual({ same: true, version: "19.2.3", jsx: "function" })
    },
  )
})
