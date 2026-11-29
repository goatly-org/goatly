import fs from "node:fs"
import { SourceMap } from "node:module"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { spawnSync } from "node:child_process"
import { createServer } from "vite"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import {
  patchRedactFile,
  REDACT_PATCHES,
  redactFileFilter,
  redactPackageFile,
  registerRedactEntry,
} from "../src/redact-patches"
import { redactFiles } from "../src/specifiers"
import { redactVitePlugins } from "../src/vite"
import { fixture, pkgDir, useRedactScript } from "./e2e-helpers"

const redactEntry = redactFiles(fixture).get("@tanstack/redact")!
const redactRoot = path.resolve(redactEntry, "../../..")
const hasBun = spawnSync("bun", ["--version"]).status === 0
const patchedFiles = [...new Set(REDACT_PATCHES.map((p) => p.file))]

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lg-redact-patches-"))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

/**
 * renders with Redact through `react`/`react-dom/server`, after loading the Redact renderer for the
 * site `site`, and shows what the browser runtime writes for a URL attribute (Redact's
 * core/attributes.js in `root`)
 */
const render = (root = redactRoot, site = fixture) => `
${useRedactScript(site)}
const { createElement: h } = await import("react")
const { renderToString } = await import("react-dom/server")
console.log(renderToString(h("main", null,
  h("a", { href: "javascript:alert(1)" }),
  h("object", { data: " JAVA\\tSCRIPT:alert(1)", type: "text/html" }),
  h("div", { "data-x": "javascript:x" }),
  h("svg", null, h("stop", { stopColor: "red" }), h("use", { xlinkHref: "#a" })),
  h("p", { style: { "--n": 1, "--e": "" } }),
  h("script", { dangerouslySetInnerHTML: { __html: 'a="<!--"' } }),
)))
const { attributeValue } = await import(${JSON.stringify(pathToFileURL(path.join(root, "dist/core/attributes.js")).href)})
console.log("browser object data: " + attributeValue("data", "javascript:alert(1)", "data"))
`

const BLOCKED =
  "javascript:throw new Error('React has blocked a javascript: URL as a security precaution.')"

function expectPatchedMarkup(html: string) {
  expect(html).toContain(`<a href="${BLOCKED}">`)
  // React blocks javascript: URLs in <object data> too (server and browser); data-* stays
  expect(html).toContain(`<object data="${BLOCKED}" type="text/html">`)
  expect(html).toContain('<div data-x="javascript:x">')
  expect(html).toContain(`browser object data: ${BLOCKED}`)
  expect(html).toContain('stop-color="red"')
  expect(html).toContain('xlink:href="#a"')
  expect(html).toContain('style="--n:1;"')
  expect(html).toContain('<script>a="<!--"</script>')
}

/** a copy of the installed Redact package's patched files (or all of dist) and package.json */
function redactCopy(dest: string, options: { all?: boolean; version?: string } = {}): string {
  fs.mkdirSync(dest, { recursive: true })
  if (options.all)
    fs.cpSync(path.join(redactRoot, "dist"), path.join(dest, "dist"), { recursive: true })
  else
    for (const file of patchedFiles) {
      fs.mkdirSync(path.dirname(path.join(dest, file)), { recursive: true })
      fs.copyFileSync(path.join(redactRoot, file), path.join(dest, file))
    }
  const pkg = JSON.parse(fs.readFileSync(path.join(redactRoot, "package.json"), "utf8"))
  if (options.version) pkg.version = options.version
  fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify(pkg))
  return dest
}

/** (the patch functions report to console.warn when no warn function is passed) */
function withWarnings<T>(run: (warn: ReturnType<typeof vi.spyOn>) => T): T {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  try {
    return run(warn)
  } finally {
    warn.mockRestore()
  }
}

/** every patched file of the Redact package in `root`, patched */
const patchAll = (root: string) =>
  Object.fromEntries(
    patchedFiles.map((file) => {
      const abs = path.join(root, file)
      return [file, patchRedactFile(abs, fs.readFileSync(abs, "utf8"))!]
    }),
  )

const isApplied = (out: Record<string, string>, patch: (typeof REDACT_PATCHES)[number]) =>
  patch.edits.every(([, to]) => out[patch.file]!.includes(to))

describe("little-gatsby-redact's patches of Redact", () => {
  it("all apply to the installed Redact", () => {
    withWarnings((warn) => {
      for (const file of patchedFiles) {
        const abs = path.join(redactRoot, file)
        const code = fs.readFileSync(abs, "utf8")
        const out = patchRedactFile(abs, code)!
        for (const patch of REDACT_PATCHES.filter((p) => p.file === file))
          for (const [, to] of patch.edits) expect(out, patch.name).toContain(to)
        expect(out).not.toContain("sourceMappingURL")
      }
      expect(warn).not.toHaveBeenCalled()
    })
  })

  it("skip a patch whose code changed, with a warning, and keep the others", () => {
    withWarnings((warn) => {
      const abs = path.join(redactRoot, "dist/server/escape.js")
      const code = fs
        .readFileSync(abs, "utf8")
        .replace("function escapeScript(value) {", "function escapeScript(value, other) {")
      const out = patchRedactFile(abs, code)!
      expect(out).toContain("function escapeScript(value, other) {")
      expect(out).toContain("lgSanitizeURL") // another patch of the file still applies
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]![0])).toMatch(
        /TanStack Redact 0\.3\.\d+: little-gatsby-redact could not apply its fix "<!-- in inline scripts/,
      )
    })
  })

  const groups = [...new Set(REDACT_PATCHES.flatMap((p) => (p.group ? [p.group] : [])))]

  it("group the server and browser halves of componentWillMount", () => {
    expect(REDACT_PATCHES.filter((p) => p.group === "class-components").map((p) => p.file)).toEqual(
      ["dist/dom/features/class/full.js", "dist/server/walk.js"],
    )
  })

  // a server half and a browser half only work together: when Redact changed where one of them
  // goes, the other is left out too (in its own file), and the other patches still apply
  for (const group of groups)
    for (const [i, broken] of REDACT_PATCHES.filter((p) => p.group === group).entries())
      it(`turn off the group "${group}" when its patch "${broken.name}" does not apply`, () => {
        const root = redactCopy(path.join(tmp, `group-${group}-${i}/node_modules/@tanstack/redact`))
        const abs = path.join(root, broken.file)
        const anchor = broken.edits[0]![0]
        const at = Math.floor(anchor.length / 2)
        const code = fs.readFileSync(abs, "utf8")
        fs.writeFileSync(
          abs,
          code.replace(anchor, anchor.slice(0, at) + "/*x*/" + anchor.slice(at)),
        )
        withWarnings((warn) => {
          const out = patchAll(root)
          for (const patch of REDACT_PATCHES)
            expect(isApplied(out, patch), patch.name).toBe(patch.group !== group)
          expect(warn).toHaveBeenCalledTimes(1)
          const message = String(warn.mock.calls[0]![0])
          expect(message).toMatch(
            /^TanStack Redact 0\.3\.\d+: little-gatsby-redact could not apply its fix /,
          )
          expect(message).toContain(`"${broken.name}" (${broken.file} has changed)`)
          expect(message).toContain(`Its fixes "${group}" only work together`)
          expect(message).toContain("server and browser halves are turned off together")
          expect(message).toContain("that difference to React is back")
          // the rest of the package keeps its decision (cached per package)
          expect(isApplied(patchAll(root), broken)).toBe(false)
          expect(warn).toHaveBeenCalledTimes(1)
        })
      })

  it("name Redact's version in a warning, also below a directory named dist", () => {
    fs.mkdirSync(path.join(tmp, "work"), { recursive: true })
    fs.writeFileSync(path.join(tmp, "work/package.json"), JSON.stringify({ version: "7.7.7" }))
    const root = redactCopy(path.join(tmp, "work/dist/site/node_modules/@tanstack/redact"), {
      version: "0.3.99",
    })
    const abs = path.join(root, "dist/server/escape.js")
    const code = fs
      .readFileSync(abs, "utf8")
      .replace("function escapeScript(value) {", "function escapeScript(value, other) {")
    fs.writeFileSync(abs, code)
    withWarnings((warn) => {
      patchRedactFile(abs, code)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]![0])).toMatch(
        /^TanStack Redact 0\.3\.99: little-gatsby-redact could not apply its fix "<!-- in inline scripts/,
      )
    })
  })

  it("decide once per package, however Windows spells its path (C:/…, C:\\…, c:\\…)", () => {
    // (Vite's ids use /, Node's file URLs give \\; on Windows both are the same package)
    const root = redactCopy(path.join(tmp, "spelled/node_modules/@tanstack/redact"))
    const abs = path.join(root, "dist/server/escape.js")
    const code = fs
      .readFileSync(abs, "utf8")
      .replace("function escapeScript(value) {", "function escapeScript(value, other) {")
    fs.writeFileSync(abs, code)
    withWarnings((warn) => {
      const out = patchRedactFile(abs, code)
      expect(warn).toHaveBeenCalledTimes(1)
      // (on Linux the \\ path is not readable: checked again, every file would be missing)
      expect(patchRedactFile(abs.replace(/\//g, "\\"), code)).toBe(out)
      expect(warn).toHaveBeenCalledTimes(1)
      // a drive letter in either case (both unreadable here, so every patch warns, once)
      const drive = "C:/lg-unreadable/node_modules/@tanstack/redact/dist/server/escape.js"
      patchRedactFile(drive, code)
      const once = warn.mock.calls.length
      expect(once).toBeGreaterThan(1)
      patchRedactFile(drive.replace("C:/", "c:\\").replace(/\//g, "\\"), code)
      expect(warn).toHaveBeenCalledTimes(once)
    })
  })

  it("check a group's later patches again without the edits of a group that is turned off", () => {
    // (no patch of today's builds on another's edits; a group that does must not be half applied)
    const root = redactCopy(path.join(tmp, "builds-on/node_modules/@tanstack/redact"))
    for (const [file, marker] of [
      ["dist/server/escape.js", "//lg-a\n"],
      ["dist/core/attributes.js", "//lg-b\n"],
    ] as const) {
      const abs = path.join(root, file)
      fs.writeFileSync(abs, marker + fs.readFileSync(abs, "utf8"))
    }
    const testPatches = [
      {
        name: "one",
        group: "lg-1",
        file: "dist/server/escape.js",
        edits: [["//lg-a\n", "//lg-a\n//lg-1\n"]],
      },
      {
        name: "two",
        group: "lg-1",
        file: "dist/core/attributes.js",
        edits: [["//lg-nowhere\n", "//lg-two\n"]],
      },
      // builds on the edit of "one"
      {
        name: "three",
        group: "lg-2",
        file: "dist/server/escape.js",
        edits: [["//lg-1\n", "//lg-1\n//lg-2\n"]],
      },
      {
        name: "four",
        group: "lg-2",
        file: "dist/core/attributes.js",
        edits: [["//lg-b\n", "//lg-b\n//lg-2\n"]],
      },
    ] satisfies (typeof REDACT_PATCHES)[number][]
    REDACT_PATCHES.push(...testPatches)
    try {
      withWarnings((warn) => {
        const out = patchAll(root)
        for (const patch of REDACT_PATCHES)
          expect(isApplied(out, patch), patch.name).toBe(!testPatches.includes(patch as any))
        expect(out["dist/core/attributes.js"]).not.toContain("//lg-2")
        expect(warn).toHaveBeenCalledTimes(2)
        expect(String(warn.mock.calls[0]![0])).toContain(
          `"two" (dist/core/attributes.js has changed). Its fixes "lg-1" only work together`,
        )
        expect(String(warn.mock.calls[1]![0])).toContain(
          `"three" (it builds on a fix in dist/server/escape.js that is turned off). Its fixes "lg-2" only work together`,
        )
      })
    } finally {
      REDACT_PATCHES.splice(REDACT_PATCHES.length - testPatches.length)
    }
  })

  it("recognize Redact's files", () => {
    expect(redactPackageFile("/x/node_modules/@tanstack/redact/dist/dom/dom.js?v=1a2b")).toBe(
      "dist/dom/dom.js",
    )
    expect(redactPackageFile("C:\\x\\node_modules\\@tanstack\\redact\\dist\\core\\a.js")).toBe(
      "dist/core/a.js",
    )
    // (a file URL of a real path: on Windows one has a drive letter, file:///C:/x/...)
    const fileUrl = pathToFileURL(path.resolve("/x/node_modules/@tanstack/redact/dist/dom/dom.js"))
    expect(redactPackageFile(fileUrl.href)).toBe("dist/dom/dom.js")
    expect(redactPackageFile("/x/node_modules/@tanstack/redact-other/dist/a.js")).toBeUndefined()
    expect(patchRedactFile("/x/node_modules/@tanstack/redact/dist/react/hooks.js", "x")).toBe(
      undefined,
    )
  })

  describe("a linked Redact checkout (its real path has no @tanstack/redact directory)", () => {
    const checkout = path.join(tmp, "linked/redact/packages/redact")
    const site = path.join(tmp, "linked/site")
    beforeAll(() => {
      // like `"@tanstack/redact": "link:../redact/packages/redact"`
      redactCopy(checkout, { all: true })
      fs.mkdirSync(path.join(site, "node_modules/@tanstack"), { recursive: true })
      fs.writeFileSync(path.join(site, "package.json"), JSON.stringify({ private: true }))
      fs.symlinkSync(
        path.relative(path.join(site, "node_modules/@tanstack"), checkout),
        path.join(site, "node_modules/@tanstack/redact"),
        "junction",
      )
    })

    it("is recognised from the entry points little-gatsby resolves, and patched", () => {
      const real = fs.realpathSync(checkout)
      const escape = path.join(real, "dist/server/escape.js")
      withWarnings((warn) => {
        expect(redactFiles(site).get("react-dom/server")).toBe(
          path.join(real, "dist/server/index.js"),
        )
        expect(redactPackageFile(escape)).toBe("dist/server/escape.js")
        // the filters of Vite (also its /-separated ids with a query) and Bun
        expect(redactFileFilter().test(escape)).toBe(true)
        expect(redactFileFilter().test(escape.replace(/\\/g, "/") + "?v=1")).toBe(true)
        expect(redactFileFilter().test(path.join(real, "src/server/escape.ts"))).toBe(false)
        expect(patchRedactFile(escape, fs.readFileSync(escape, "utf8"))).toContain(
          "value = lgSanitizeURL(name, value);",
        )
        expect(warn).not.toHaveBeenCalled()
      })
    })

    it("is patched by the Vite plugin", async () => {
      const plugins = (
        await redactVitePlugins({
          isBuild: true,
          root: site,
          files: redactFiles(site),
          warn: console.warn,
        })
      ).flat() as any[]
      const plugin = plugins.find((p) => p?.name === "little-gatsby:redact-patches")
      const escape = path.join(fs.realpathSync(checkout), "dist/server/escape.js")
      expect(plugin.transform.filter.id.test(escape)).toBe(true)
      expect(plugin.transform.handler(fs.readFileSync(escape, "utf8"), escape).code).toContain(
        "lgSanitizeURL",
      )
    })

    it("is patched when Node loads it (dev SSR, Node code)", () => {
      const script = path.join(tmp, "render-linked.mjs")
      fs.writeFileSync(script, render(fs.realpathSync(checkout), site))
      const run = spawnSync(process.execPath, [script], { cwd: site, encoding: "utf8" })
      expect(run.stderr).toBe("")
      expectPatchedMarkup(run.stdout)
    })
  })

  it("warn once when an entry point of Redact is not recognised (its fixes would be missing)", () => {
    const file = path.join(tmp, "unknown/build/react/index.js")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, "export {}\n")
    withWarnings((warn) => {
      registerRedactEntry(file)
      registerRedactEntry(file)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]![0])).toContain(
        `TanStack Redact at ${path.dirname(file)}: little-gatsby-redact does not recognise the files of this package (${file}, …)`,
      )
    })
  })

  it("warn once for a Redact package that is not recognised, not once per entry point", () => {
    // a linked fork under another name: its entry points are in dist/react, dist/dom, …
    const fork = path.join(tmp, "fork/redact-fork")
    const site = path.join(tmp, "fork/site")
    redactCopy(fork, { all: true })
    const pkg = JSON.parse(fs.readFileSync(path.join(fork, "package.json"), "utf8"))
    fs.writeFileSync(
      path.join(fork, "package.json"),
      JSON.stringify({ ...pkg, name: "redact-fork" }),
    )
    fs.mkdirSync(path.join(site, "node_modules/@tanstack"), { recursive: true })
    fs.writeFileSync(path.join(site, "package.json"), JSON.stringify({ private: true }))
    fs.symlinkSync(
      path.relative(path.join(site, "node_modules/@tanstack"), fork),
      path.join(site, "node_modules/@tanstack/redact"),
      "junction",
    )
    const real = fs.realpathSync(fork)
    withWarnings((warn) => {
      const files = redactFiles(site)
      expect(new Set([...files.values()].map((f) => path.dirname(f))).size).toBeGreaterThan(1)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]![0])).toContain(
        `TanStack Redact at ${real}: little-gatsby-redact does not recognise the files of this package (${path.join(real, "dist")}`,
      )
    })
  })

  it("give Vite a source map of the edits: what follows inserted code maps to its line in Redact", async () => {
    const plugins = (
      await redactVitePlugins({
        isBuild: false,
        root: pkgDir,
        files: redactFiles(pkgDir),
        warn: console.warn,
      })
    ).flat() as any[]
    const plugin = plugins.find((p) => p?.name === "little-gatsby:redact-patches")
    for (const file of patchedFiles) {
      const abs = path.join(redactRoot, file)
      const code = fs.readFileSync(abs, "utf8")
      expect(plugin.transform.filter.id.test(abs)).toBe(true)
      const result = plugin.transform.handler(code, abs)
      expect(result.map.mappings, file).not.toBe("")
      const map = new SourceMap({ ...result.map, version: 3 })
      const original = code.split("\n")
      const patched = result.code.split("\n")
      // every function of Redact's that is in the patched file once
      let checked = 0
      for (const [line, text] of patched.entries()) {
        if (!/^(?:async )?function \w+\(/.test(text)) continue
        if (patched.filter((l: string) => l === text).length !== 1) continue
        const at = original.indexOf(text)
        if (at === -1) continue
        expect(map.findEntry(line, 0), `${file}: ${text}`).toMatchObject({
          originalLine: at,
          originalColumn: 0,
        })
        checked++
      }
      expect(checked, file).toBeGreaterThan(0)
    }
  })

  it("map stack positions in patched files to Redact's sources in Vite's dev server", async () => {
    const root = path.join(tmp, "vite-site")
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ private: true }))
    const server = await createServer({
      configFile: false,
      root,
      appType: "custom",
      logLevel: "silent",
      plugins: await redactVitePlugins({
        isBuild: false,
        root,
        files: redactFiles(root),
        warn: console.warn,
      }),
      optimizeDeps: { entries: [], noDiscovery: true },
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: null,
        fs: { allow: [root, redactRoot] },
      },
    })
    try {
      const reconcile = path.join(redactRoot, "dist/dom/reconcile.js")
      const result = await server.environments.client.transformRequest(
        // `/@fs/` + the path with forward slashes (on Windows `D:/...`, not `/@fsD:\\...`)
        `/@fs/${reconcile.replaceAll("\\", "/").replace(/^\//, "")}`,
      )
      expect(result!.code).toContain("function lgTreeOrder")
      const map = new SourceMap({ ...(result!.map as any), version: 3 })
      const line = result!.code
        .split("\n")
        .findIndex((l) => l.startsWith("function commitPlacements("))
      const entry = map.findEntry(line, 0) as any
      expect(entry.originalSource).toMatch(/src\/dom\/reconcile\.ts$/)
      const source = fs
        .readFileSync(path.join(redactRoot, "src/dom/reconcile.ts"), "utf8")
        .split("\n")
      expect(source[entry.originalLine]).toContain("function commitPlacements(")
    } finally {
      await server.close()
    }
  })

  it("apply when Node loads Redact (dev SSR, Node code)", () => {
    const script = path.join(tmp, "render-node.mjs")
    fs.writeFileSync(script, render())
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
        `${render()}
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
