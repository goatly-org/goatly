import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, describe, expect, it, vi } from "vitest"
import { patchRedactFile, REDACT_PATCHES, redactPackageFile } from "../src/node/redact-patches"
import { redactFiles } from "../src/node/vite/redact"
import { reporter } from "../src/node/reporter"

const redactEntry = redactFiles().get("@tanstack/redact")!
const redactRoot = path.resolve(redactEntry, "../../..")
const moduleHooks = path.resolve(import.meta.dirname, "../dist/node/compat/module-hooks.js")
const fixture = path.resolve(import.meta.dirname, "fixtures/redact")
const hasBun = spawnSync("bun", ["--version"]).status === 0

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lg-redact-patches-"))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

/** renders with Redact through `react`/`react-dom/server`, after registering the module hooks */
const RENDER = `
import { registerGatsbyModuleHooks } from ${JSON.stringify(moduleHooks)}
registerGatsbyModuleHooks()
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

describe("little-gatsby's patches of Redact", () => {
  it("all apply to the installed Redact", () => {
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    try {
      for (const file of new Set(REDACT_PATCHES.map((p) => p.file))) {
        const abs = path.join(redactRoot, file)
        const code = fs.readFileSync(abs, "utf8")
        const out = patchRedactFile(abs, code)!
        for (const patch of REDACT_PATCHES.filter((p) => p.file === file))
          for (const [, to] of patch.edits) expect(out, patch.name).toContain(to)
        expect(out).not.toContain("sourceMappingURL")
      }
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it("skip a patch whose code changed, with a warning, and keep the others", () => {
    const warn = vi.spyOn(reporter, "warn").mockImplementation(() => {})
    try {
      const abs = path.join(redactRoot, "dist/server/escape.js")
      const code = fs
        .readFileSync(abs, "utf8")
        .replace("function escapeScript(value) {", "function escapeScript(value, other) {")
      const out = patchRedactFile(abs, code)!
      expect(out).toContain("function escapeScript(value, other) {")
      expect(out).toContain("lgSanitizeURL") // another patch of the file still applies
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]![0])).toMatch(
        /TanStack Redact 0\.3\.\d+: little-gatsby could not apply its fix "<!-- in inline scripts/,
      )
    } finally {
      warn.mockRestore()
    }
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
const redact = await import(${JSON.stringify(redactEntry)})
console.log(JSON.stringify({ same: lib.useState === redact.useState, version: lib.version, jsx: lib.jsx }))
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
