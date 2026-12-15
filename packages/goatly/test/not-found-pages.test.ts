import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { actionsFor, freshState } from "./helpers"
import { normalizeNotFoundPagesOption } from "../src/node/config/not-found-pages"
import { normalizeConfig } from "../src/node/config"
import { createProd404Plugin } from "../src/node/internal-plugins/data-bridge"
import {
  isKeptNotFoundMirror,
  isNotFoundPage,
  notFoundMirrorSources,
  notFoundPagePaths,
  notFoundPagesManifest,
  pageAliases,
  reportNotFoundPages,
  resolveNotFoundEntries,
  resolveNotFoundPages,
  runtimeNotFoundPages,
  scopedMirrorTargets,
} from "../src/node/not-found-pages"
import { computeMatchPaths } from "../src/node/vite/plugin"
import { waitForCascade } from "../src/node/api-runner"
import { getActionsForApi } from "../src/node/actions"
import { store } from "../src/node/redux"
import { PanicError, reporter } from "../src/node/reporter"
import type { NotFoundScope } from "../src/node/types"

const EXAMPLE = `Example: notFoundPages: ["/de", "/fr"] or { "/de": "/de/404/", "/de-at": "/de/404/" }`
const opts = { pathPrefix: "", trailingSlash: "always" as const }
const normalize = (
  raw: unknown,
  o: Partial<Parameters<typeof normalizeNotFoundPagesOption>[1]> = {},
) => normalizeNotFoundPagesOption(raw, { ...opts, ...o })
const problemsOf = (raw: unknown) => normalize(raw).problems
const scope = (prefix: string, page = `${prefix}/404/`, explicit = false): NotFoundScope => ({
  prefix,
  page,
  explicit,
})

afterEach(() => vi.restoreAllMocks())

describe("normalizeNotFoundPagesOption", () => {
  it("no option: no sections", () => {
    expect(normalize(undefined)).toEqual({ scopes: [], problems: [], warnings: [] })
    expect(normalize(null)).toEqual({ scopes: [], problems: [], warnings: [] })
    expect(normalize([])).toEqual({ scopes: [], problems: [], warnings: [] })
    expect(normalize({})).toEqual({ scopes: [], problems: [], warnings: [] })
  })

  it("list form: <section>/404/ with the trailingSlash option, longest prefix first", () => {
    expect(normalize(["/fr", "/de", "/de/shop"])).toEqual({
      scopes: [scope("/de/shop"), scope("/de"), scope("/fr")],
      problems: [],
      warnings: [],
    })
    expect(normalize(["/de"], { trailingSlash: "never" }).scopes).toEqual([scope("/de", "/de/404")])
    expect(normalize(["/de"], { trailingSlash: "ignore" }).scopes).toEqual([scope("/de")])
    // a trailing slash or surrounding blanks don't make another section
    expect(normalize(["/de/", " /fr "]).scopes).toEqual([scope("/de"), scope("/fr")])
  })

  it("object form: section -> any page, trailingSlash applied to the page", () => {
    const { scopes, problems } = normalize({
      "/de": "/de/404/",
      "/de-at": "/de/404/",
      "/fr": "/fr/introuvable",
    })
    expect(problems).toEqual([])
    expect(scopes).toEqual([
      scope("/de-at", "/de/404/", true),
      scope("/de", "/de/404/", true),
      scope("/fr", "/fr/introuvable/", true),
    ])
    expect(normalize({ "/fr": "/fr/introuvable/" }, { trailingSlash: "never" }).scopes).toEqual([
      scope("/fr", "/fr/introuvable", true),
    ])
    expect(normalize({ "/fr": "/fr/introuvable" }, { trailingSlash: "ignore" }).scopes).toEqual([
      scope("/fr", "/fr/introuvable", true),
    ])
    // file-like pages keep their name
    expect(normalize({ "/de-at": "/de/404.html" }).scopes).toEqual([
      scope("/de-at", "/de/404.html", true),
    ])
    expect(normalize({ "/x": "/404.html" }, { trailingSlash: "never" }).scopes).toEqual([
      scope("/x", "/404.html", true),
    ])
    expect(normalize({ "/de/": " /de/404/ " }).scopes).toEqual([scope("/de", "/de/404/", true)])
  })

  it("decodes sections and pages", () => {
    expect(normalize(["/%C3%BCber"]).scopes).toEqual([scope("/über", "/über/404/")])
    expect(normalize({ "/fr": "/fr/%C3%A9chec/" }).scopes).toEqual([
      scope("/fr", "/fr/échec/", true),
    ])
    expect(normalize(["/100%25"]).scopes).toEqual([scope("/100%")])
  })

  it("rejects anything but a list or a plain object (one problem, it has an example)", () => {
    for (const raw of ["/de", 1, true, new Map([["/de", "/de/404/"]]), new Date(0)]) {
      const { scopes, problems } = normalize(raw)
      expect(scopes).toEqual([])
      expect(problems).toHaveLength(1)
      expect(problems[0]).toMatch(
        /^it must be a list of sections like \["\/de", "\/fr"\] or an object like \{ "\/de": "\/de\/404\/" \}, got /,
      )
    }
    expect(problemsOf("/de")[0]).toMatch(/got "\/de"$/)
    // an object without prototype is a plain object too
    const bare = Object.assign(Object.create(null), { "/de": "/de/404/" })
    expect(normalize(bare)).toEqual({
      scopes: [scope("/de", "/de/404/", true)],
      problems: [],
      warnings: [],
    })
  })

  it("sections must be paths starting with a slash", () => {
    expect(problemsOf([1])).toEqual([`1: a section must be a path starting with "/"`, EXAMPLE])
    expect(problemsOf([null])).toEqual([
      `null: a section must be a path starting with "/"`,
      EXAMPLE,
    ])
    expect(problemsOf(["de"])).toEqual([
      `"de": a section must be a path starting with "/" (did you mean "/de"?)`,
      EXAMPLE,
    ])
    expect(problemsOf([" de "])[0]).toBe(
      `" de ": a section must be a path starting with "/" (did you mean "/de"?)`,
    )
    expect(problemsOf([""])[0]).toBe(`"": a section must be a path starting with "/"`)
    expect(problemsOf({ de: "/de/404/" })[0]).toBe(
      `"de": a section must be a path starting with "/" (did you mean "/de"?)`,
    )
  })

  it("rejects the root and the root 404 page as sections", () => {
    for (const key of ["/", "//", "/404", "/404/", "/404.html"])
      expect(problemsOf([key])).toEqual([
        `${JSON.stringify(key)}: the 404 page of all other URLs is always src/pages/404 ("/404/", built as "/404.html"); remove this entry`,
        EXAMPLE,
      ])
    expect(problemsOf({ "/": "/404/" })[0]).toMatch(/^"\/": the 404 page of all other URLs/)
    // below a section, "404" is a section name like any other
    expect(normalize(["/404/x"]).scopes).toEqual([scope("/404/x")])
  })

  it("rejects patterns", () => {
    for (const key of [
      "/:lang/*",
      "/:lang",
      "/de?x",
      "/de/*",
      "/de#x",
      "/de x",
      "/de//x",
      "/de/../x",
      "/de/./x",
      "/de\\x",
      "/de%3Fx",
    ])
      expect(problemsOf([key])).toEqual([
        `${JSON.stringify(key)}: only plain path prefixes are supported, not patterns; list each section, e.g. "/de", "/fr"`,
        EXAMPLE,
      ])
  })

  it("rejects 404 page paths as sections, suggesting the section or the object form", () => {
    expect(problemsOf(["/de/404/"])).toEqual([
      `"/de/404/" looks like a 404 page path; list its section ("/de"), or map the section to the page: { "/de": "/de/404/" }`,
      EXAMPLE,
    ])
    expect(problemsOf(["/de/x.html"])[0]).toBe(
      `"/de/x.html" looks like a 404 page path; list its section ("/de"), or map the section to the page: { "/de": "/de/x.html" }`,
    )
    expect(problemsOf(["/de/404.html"])[0]).toBe(
      `"/de/404.html" looks like a 404 page path; list its section ("/de"), or map the section to the page: { "/de": "/de/404.html" }`,
    )
    expect(problemsOf({ "/de/shop/404": "/de/404/" })[0]).toMatch(
      /^"\/de\/shop\/404" looks like a 404 page path; list its section \("\/de\/shop"\)/,
    )
  })

  it("rejects malformed %-escapes", () => {
    expect(problemsOf(["/de/%E0%A4%A"])).toEqual([`"/de/%E0%A4%A": invalid %-escape`, EXAMPLE])
    expect(problemsOf(["/100%"])[0]).toBe(`"/100%": invalid %-escape`)
  })

  it("rejects pages that are not page paths", () => {
    const bad = (value: unknown) =>
      `"/de": the 404 page must be a page path starting with "/" (no "?", "#", "*" or ":param"), got ${JSON.stringify(value)}`
    for (const value of [404, "de/404", "/de/:x", "/de/*", "/de/404/?x", "/de/404/#x", true])
      expect(problemsOf({ "/de": value })).toEqual([bad(value), EXAMPLE])
    expect(problemsOf({ "/de": null })[0]).toBe(bad(null))
    expect(problemsOf({ "/de": undefined })[0]).toBe(bad(undefined))
    expect(problemsOf({ "/de": "/de/%E0%A4%A" })[0]).toBe(bad("/de/%E0%A4%A"))
  })

  it("rejects sections listed twice", () => {
    expect(problemsOf(["/de", "/de/"])).toEqual([
      `"/de" is listed twice ("/de" and "/de/")`,
      EXAMPLE,
    ])
    expect(problemsOf(["/%C3%BCber", "/über"])[0]).toBe(
      `"/über" is listed twice ("/%C3%BCber" and "/über")`,
    )
    expect(problemsOf({ "/de": "/de/404/", "/de/": "/de/x/" })[0]).toBe(
      `"/de" is listed twice ("/de" and "/de/")`,
    )
  })

  it("collects every problem, keeps the valid sections and ends with an example", () => {
    const { scopes, problems } = normalize(["/fr", "de", "/", "/de/*", "/fr/"])
    expect(scopes).toEqual([scope("/fr")])
    expect(problems).toHaveLength(5)
    expect(problems[0]).toMatch(/^"de": /)
    expect(problems[1]).toMatch(/^"\/": /)
    expect(problems[2]).toMatch(/^"\/de\/\*": /)
    expect(problems[3]).toMatch(/^"\/fr" is listed twice/)
    expect(problems[4]).toBe(EXAMPLE)
  })

  it("warns about sections that start with the pathPrefix", () => {
    const { scopes, warnings, problems } = normalize(["/blog/de", "/blog", "/blogger"], {
      pathPrefix: "/blog",
    })
    expect(problems).toEqual([])
    expect(scopes.map((s) => s.prefix)).toEqual(["/blog/de", "/blogger", "/blog"])
    expect(warnings).toEqual([
      `notFoundPages: the section "/blog/de" starts with the pathPrefix "/blog"; sections are site paths without pathPrefix ("/de")`,
      `notFoundPages: the section "/blog" starts with the pathPrefix "/blog"; sections are site paths without pathPrefix ("/")`,
    ])
    expect(normalize(["/blog/de"]).warnings).toEqual([])
    // an absolute URL pathPrefix (assetPrefix-style) is not a site path
    expect(normalize(["/blog/de"], { pathPrefix: "https://cdn.example.com" }).warnings).toEqual([])
  })
})

describe("pageAliases / scopedMirrorTargets / notFoundMirrorSources", () => {
  const de = [scope("/de")]

  it("pageAliases: the path, toggled slash, and what a mirror copies", () => {
    expect(pageAliases("/de/404/", de)).toEqual(["/de/404/", "/de/404"])
    expect(pageAliases("/404.html", [])).toEqual(["/404.html", "/404.html/", "/404/", "/404"])
    expect(pageAliases("/de/404.html", de)).toEqual([
      "/de/404.html",
      "/de/404.html/",
      "/de/404/",
      "/de/404",
    ])
    // …/404.html is …/404/ too (like /404.html and /404/), also outside the sections
    expect(pageAliases("/fr/404.html", de)).toEqual([
      "/fr/404.html",
      "/fr/404.html/",
      "/fr/404/",
      "/fr/404",
    ])
    expect(pageAliases("/de/x.html", de)).toEqual(["/de/x.html", "/de/x.html/"])
    expect(pageAliases("/de/500.html", de)).toEqual(["/de/500.html", "/de/500.html/"])
    // mirrors of mirrors, and cycles terminate
    const cyclic = [scope("/a", "/b/404.html", true), scope("/b", "/a/404.html", true)]
    expect(pageAliases("/a/404.html", cyclic)).toEqual([
      "/a/404.html",
      "/a/404.html/",
      "/a/404/",
      "/a/404",
      "/b/404.html",
      "/b/404.html/",
      "/b/404/",
      "/b/404",
    ])
  })

  it("scopedMirrorTargets: the <section>/404.html pages copied from a page", () => {
    expect(scopedMirrorTargets("/de/404/", de)).toEqual(["/de/404.html"])
    expect(scopedMirrorTargets("/de/404", de)).toEqual(["/de/404.html"])
    expect(scopedMirrorTargets("/de/404.html", de)).toEqual([])
    expect(scopedMirrorTargets("/de/x/", de)).toEqual([])
    expect(scopedMirrorTargets("/404/", de)).toEqual([])
    const root = [scope("/x", "/404.html", true)]
    expect(scopedMirrorTargets("/404/", root)).toEqual(["/x/404.html"])
    expect(scopedMirrorTargets("/404.html", root)).toEqual(["/x/404.html"])
    const chained = [scope("/de-at", "/de/404.html", true), scope("/de", "/de/404/", true)]
    expect(scopedMirrorTargets("/de/404/", chained)).toEqual(["/de-at/404.html", "/de/404.html"])
    expect(scopedMirrorTargets("/de/404.html", chained)).toEqual(["/de-at/404.html"])
    expect(scopedMirrorTargets("/de/404/", [])).toEqual([])
    // a section set to its own <section>/404.html: copied from <section>/404/
    const own = [scope("/de", "/de/404.html", true)]
    expect(scopedMirrorTargets("/de/404/", own)).toEqual(["/de/404.html"])
    expect(scopedMirrorTargets("/de/404.html", own)).toEqual([])
    // (memoized per sections array: the same answer again)
    expect(scopedMirrorTargets("/de/404/", chained)).toEqual(["/de-at/404.html", "/de/404.html"])
  })

  it("notFoundMirrorSources: the pages a prod-404-500 page copies", () => {
    expect(notFoundMirrorSources("/404.html", de)).toEqual(["/404/", "/404"])
    expect(notFoundMirrorSources("/500.html", de)).toEqual(["/500/", "/500"])
    expect(notFoundMirrorSources("/404.html", [])).toEqual(["/404/", "/404"])
    expect(notFoundMirrorSources("/de/404.html", de)).toEqual(["/de/404/", "/de/404"])
    expect(notFoundMirrorSources("/de/404.html", [scope("/de", "/de/404")])).toEqual([
      "/de/404",
      "/de/404/",
    ])
    expect(
      notFoundMirrorSources("/de-at/404.html", [
        scope("/de-at", "/de/404.html", true),
        scope("/de", "/de/404/", true),
      ]),
    ).toEqual(["/de/404.html", "/de/404.html/", "/de/404/", "/de/404"])
    expect(notFoundMirrorSources("/de/404.html", [])).toEqual([])
    expect(notFoundMirrorSources("/de/404/", de)).toEqual([])
    expect(notFoundMirrorSources("/de/x/", de)).toEqual([])
    expect(notFoundMirrorSources("/fr/404.html", de)).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------
// store-based: pages created through actions, mirrored by the prod-404-500 plugin

let component: string
let listComponent: string
let notFoundComponent: string
beforeAll(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-not-found-"))
  component = path.join(dir, "page.tsx")
  listComponent = path.join(dir, "list.tsx")
  notFoundComponent = path.join(dir, "fr", "404.tsx")
  fs.mkdirSync(path.dirname(notFoundComponent))
  for (const file of [component, listComponent, notFoundComponent])
    fs.writeFileSync(file, "export default () => null")
})

/** prod-404-500 is p0, "other-plugin" p1; pages of `create` come from the site (no plugin id) */
function setup(config: Record<string, any> = {}, { prod = true } = {}) {
  freshState([
    ...(prod ? [{ name: "prod-404-500", module: createProd404Plugin().module }] : []),
    { name: "other-plugin", module: {} },
  ])
  store.dispatch({ type: "SET_SITE_CONFIG", payload: normalizeConfig(config) })
}

async function create(pagePath: string, extra: Record<string, unknown> = {}) {
  actionsFor("site", "createPages").createPage({ path: pagePath, component, ...extra })
  await waitForCascade()
}

async function createByOther(pagePath: string, extra: Record<string, unknown> = {}) {
  const other = store.getState().flattenedPlugins.find((p) => p.name === "other-plugin")!
  getActionsForApi("createPages", other).createPage({ path: pagePath, component, ...extra })
  await waitForCascade()
}

const page = (p: string) => store.getState().pages.get(p)
const paths = () => [...store.getState().pages.keys()].sort()
const prodId = () => store.getState().flattenedPlugins.find((p) => p.name === "prod-404-500")!.id

describe("prod-404-500 with notFoundPages", () => {
  it("mirrors a section's 404 page to <section>/404.html, without matchPath", async () => {
    setup({ notFoundPages: ["/de"] })
    await create("/de/404/", { context: { lang: "de" }, matchPath: "/de/*" })
    expect(paths()).toEqual(["/de/404.html", "/de/404/"])
    const mirror = page("/de/404.html")!
    expect(mirror.matchPath).toBeUndefined()
    expect(mirror.context).toEqual({ lang: "de" })
    expect(mirror.component).toBe(page("/de/404/")!.component)
    expect(mirror.pluginCreatorId).toBe(prodId())
    expect(prodId()).toBe("p0")
    // the source keeps its matchPath
    expect(page("/de/404/")!.matchPath).toBe("/de/*")
  })

  it("mirrors /de/404 with trailingSlash never (and ignore)", async () => {
    setup({ notFoundPages: ["/de"], trailingSlash: "never" })
    await create("/de/404/", { context: { a: 1 } })
    expect(paths()).toEqual(["/de/404", "/de/404.html"])
    expect(page("/de/404.html")!.context).toEqual({ a: 1 })
    expect(page("/de/404.html")!.pluginCreatorId).toBe("p0")

    setup({ notFoundPages: ["/de"], trailingSlash: "ignore" })
    await create("/de/404")
    expect(paths()).toEqual(["/de/404", "/de/404.html"])
  })

  it("object form: one mirror per section", async () => {
    setup({ notFoundPages: { "/de": "/de/404/", "/de-at": "/de/404/" } })
    await create("/de/404/", { context: { lang: "de" } })
    expect(paths()).toEqual(["/de-at/404.html", "/de/404.html", "/de/404/"])
    for (const p of ["/de-at/404.html", "/de/404.html"]) {
      expect(page(p)!.context).toEqual({ lang: "de" })
      expect(page(p)!.pluginCreatorId).toBe("p0")
      expect(page(p)!.matchPath).toBeUndefined()
    }
  })

  it("a section may use the root 404 page", async () => {
    setup({ notFoundPages: { "/x": "/404.html" } })
    await create("/404/", { context: { root: true } })
    expect(paths()).toEqual(["/404.html", "/404/", "/x/404.html"])
    expect(page("/404.html")!.context).toEqual({ root: true })
    expect(page("/x/404.html")!.context).toEqual({ root: true })
    expect(page("/x/404.html")!.pluginCreatorId).toBe("p0")
  })

  it("a section may use another section's mirror", async () => {
    setup({ notFoundPages: { "/de-at": "/de/404.html", "/de": "/de/404/" } })
    await create("/de/404/", { context: { lang: "de" } })
    expect(paths()).toEqual(["/de-at/404.html", "/de/404.html", "/de/404/"])
    expect(page("/de-at/404.html")!.context).toEqual({ lang: "de" })
    expect(resolveNotFoundPages().entries).toEqual([
      { prefix: "/de-at", path: "/de-at/404.html", source: "/de/404.html", file: "de-at/404.html" },
      { prefix: "/de", path: "/de/404.html", source: "/de/404/", file: "de/404.html" },
    ])
  })

  it("never overwrites a <section>/404.html of another plugin or the site", async () => {
    setup({ notFoundPages: ["/de"] })
    await createByOther("/de/404.html", { context: { who: "other" } })
    await create("/de/404/", { context: { who: "src" } })
    expect(page("/de/404.html")!.context).toEqual({ who: "other" })
    expect(page("/de/404.html")!.pluginCreatorId).toBe("p1")

    // created later: replaces the own mirror, which then stays
    setup({ notFoundPages: ["/de"] })
    await create("/de/404/", { context: { who: "src" } })
    expect(page("/de/404.html")!.pluginCreatorId).toBe("p0")
    await createByOther("/de/404.html", { context: { who: "other" } })
    await create("/de/404/", { context: { who: "src again" } })
    expect(page("/de/404.html")!.context).toEqual({ who: "other" })
    expect(page("/de/404.html")!.pluginCreatorId).toBe("p1")

    // the site's own page (e.g. src/pages/de/404.html.tsx) too
    setup({ notFoundPages: ["/de"] })
    await create("/de/404.html", { context: { who: "site" } })
    await create("/de/404/", { context: { who: "src" } })
    expect(page("/de/404.html")!.context).toEqual({ who: "site" })
  })

  it("updates its own mirror when the page is re-created", async () => {
    setup({ notFoundPages: ["/de"] })
    await create("/de/404/", { context: { v: 1 } })
    expect(page("/de/404.html")!.context).toEqual({ v: 1 })
    await create("/de/404/", { context: { v: 2 }, matchPath: "/de/*" })
    expect(page("/de/404.html")!.context).toEqual({ v: 2 })
    expect(page("/de/404.html")!.matchPath).toBeUndefined()
    expect(page("/de/404.html")!.pluginCreatorId).toBe("p0")
  })

  it("deletes its own copies with the page they copy, as Gatsby deletes /404.html", async () => {
    setup({ notFoundPages: { "/de": "/de/404/", "/de-at": "/de/404.html" } })
    const { deletePage } = actionsFor("site", "createPages")
    await create("/404/")
    await create("/500/")
    await create("/de/404/")
    expect(paths()).toEqual([
      "/404.html",
      "/404/",
      "/500.html",
      "/500/",
      "/de-at/404.html",
      "/de/404.html",
      "/de/404/",
    ])
    deletePage({ path: "/404/" })
    // (/de-at/404.html is a copy of /de/404.html: it goes with it)
    deletePage({ path: "/de/404/" })
    expect(paths()).toEqual(["/500.html", "/500/"])

    // a copy stays while another page it copies is there
    setup({ notFoundPages: ["/de"], trailingSlash: "ignore" })
    await create("/de/404/")
    await create("/de/404")
    deletePage({ path: "/de/404/" })
    expect(paths()).toEqual(["/de/404", "/de/404.html"])
    deletePage({ path: "/de/404" })
    expect(paths()).toEqual([])

    // a page of another plugin or the site stays
    setup({ notFoundPages: ["/de"] })
    await create("/404.html", { context: { who: "site" } })
    await createByOther("/de/404.html", { context: { who: "other" } })
    await create("/404/")
    await create("/de/404/")
    deletePage({ path: "/404/" })
    deletePage({ path: "/de/404/" })
    expect(paths()).toEqual(["/404.html", "/de/404.html"])
  })

  it("mirrors only the configured pages", async () => {
    setup({ notFoundPages: ["/blog", "/de"] })
    await create("/blog/404-errors/")
    await create("/de/404/x/")
    await create("/de/x/404/")
    await create("/fr/404/")
    expect(paths()).toEqual(["/blog/404-errors/", "/de/404/x/", "/de/x/404/", "/fr/404/"])
  })

  it("without the option: only /404/ -> /404.html and /500/ -> /500.html, as before", async () => {
    setup()
    expect(store.getState().config.notFoundPages).toBeUndefined()
    await create("/de/404/", { matchPath: "/de/*" })
    expect(paths()).toEqual(["/de/404/"])
    await create("/404/", { context: { a: 1 } })
    await create("/500/")
    expect(paths()).toEqual(["/404.html", "/404/", "/500.html", "/500/", "/de/404/"])
    expect(page("/404.html")!.context).toEqual({ a: 1 })
    expect(page("/404.html")!.pluginCreatorId).toBe("p0")

    setup({ trailingSlash: "never" })
    await create("/404")
    expect(paths()).toEqual(["/404", "/404.html"])
  })

  it("a copy follows path / matchPath in its page's context (createPage would reject it)", async () => {
    setup({ notFoundPages: ["/de"] })
    const error = vi.spyOn(reporter, "error")
    const panic = vi.spyOn(reporter, "panic")
    await create("/de/404/", {
      matchPath: "/de/*",
      context: { path: "/de/404/", matchPath: "/de/*", lang: "de" },
    })
    expect(error).not.toHaveBeenCalled()
    expect(panic).not.toHaveBeenCalled()
    expect(paths()).toEqual(["/de/404.html", "/de/404/"])
    expect(page("/de/404.html")!.context).toEqual({ path: "/de/404.html", lang: "de" })
    expect(page("/de/404/")!.context).toEqual({ path: "/de/404/", matchPath: "/de/*", lang: "de" })

    await create("/de/404/", { context: { matchPath: undefined, lang: "de" } })
    expect(page("/de/404.html")!.context).toEqual({ lang: "de" })
    expect(error).not.toHaveBeenCalled()
  })

  it("the root mirror keeps a matchPath, as before", async () => {
    setup({ notFoundPages: ["/de"] })
    await create("/404/", { matchPath: "/*" })
    expect(page("/404.html")!.matchPath).toBe("/*")
  })
})

describe("resolveNotFoundPages and friends", () => {
  it("prefers the <section>/404.html mirror", async () => {
    setup({ notFoundPages: ["/de"] })
    await create("/de/404/")
    const { entries, problems, notes } = resolveNotFoundPages()
    expect(entries).toEqual([
      { prefix: "/de", path: "/de/404.html", source: "/de/404/", file: "de/404.html" },
    ])
    expect(problems).toEqual([])
    expect(notes).toEqual([])
    expect(runtimeNotFoundPages()).toEqual([
      { prefix: "/de", path: "/de/404.html", source: "/de/404/" },
    ])
    expect(notFoundPagePaths()).toEqual(new Set(["/de/404.html", "/de/404/"]))
    expect(isNotFoundPage("/de/404/")).toBe(true)
    expect(isNotFoundPage("/de/404.html")).toBe(true)
    expect(isNotFoundPage("/404.html")).toBe(true)
    expect(isNotFoundPage("/404/")).toBe(false)
    expect(isNotFoundPage("/de/x/")).toBe(false)
    // the store's sections by default
    expect(notFoundMirrorSources("/de/404.html")).toEqual(["/de/404/", "/de/404"])
  })

  it("falls back to the configured page (no prod-404-500)", async () => {
    setup({ notFoundPages: ["/de"] }, { prod: false })
    await create("/de/404/")
    const { entries } = resolveNotFoundPages()
    expect(entries).toEqual([{ prefix: "/de", path: "/de/404/", file: "de/404/index.html" }])
    expect("source" in entries[0]!).toBe(false)
    expect(notFoundPagePaths()).toEqual(new Set(["/de/404/"]))

    setup({ notFoundPages: ["/de"], trailingSlash: "never" }, { prod: false })
    await create("/de/404")
    expect(resolveNotFoundPages().entries).toEqual([
      { prefix: "/de", path: "/de/404", file: "de/404/index.html" },
    ])
  })

  it("reports sections without a page, listing the 404 pages found", async () => {
    setup({ notFoundPages: ["/de", "/fr"] })
    let result = resolveNotFoundPages()
    expect(result.entries).toEqual([])
    expect(result.problems).toEqual([
      `notFoundPages: the section "/de" uses the 404 page "/de/404/", but no page has that path. Create src/pages/de/404.js (or createPage({ path: "/de/404/" })) or fix the path.`,
      `notFoundPages: the section "/fr" uses the 404 page "/fr/404/", but no page has that path. Create src/pages/fr/404.js (or createPage({ path: "/fr/404/" })) or fix the path.`,
    ])
    await create("/de/404/")
    await create("/404/")
    await create("/about/")
    result = resolveNotFoundPages()
    expect(result.entries.map((e) => e.prefix)).toEqual(["/de"])
    expect(result.problems).toEqual([
      `notFoundPages: the section "/fr" uses the 404 page "/fr/404/", but no page has that path. Create src/pages/fr/404.js (or createPage({ path: "/fr/404/" })) or fix the path. 404 pages found: "/404.html", "/404/", "/de/404.html", "/de/404/"`,
    ])
  })

  it("notes a set page that loses to an existing <section>/404.html", async () => {
    setup({ notFoundPages: { "/de": "/de/nicht-gefunden/" } })
    await createByOther("/de/404.html")
    await create("/de/nicht-gefunden/")
    const { entries, notes } = resolveNotFoundPages()
    expect(entries).toEqual([
      { prefix: "/de", path: "/de/404.html", source: "/de/nicht-gefunden/", file: "de/404.html" },
    ])
    expect(notes).toEqual([
      `notFoundPages: the section "/de" is set to "/de/nicht-gefunden/", but the page "/de/404.html" already exists (made by another plugin or the site) and is what static hosts serve for "/de/…"; goatly uses "/de/404.html" too. Remove that page or set the section to it.`,
    ])

    // the list form names no page: nothing to note
    setup({ notFoundPages: ["/de"] })
    await createByOther("/de/404.html")
    await create("/de/404/")
    expect(resolveNotFoundPages().notes).toEqual([])
    expect(resolveNotFoundPages().entries[0]!.path).toBe("/de/404.html")

    // nor when the section uses its own mirror
    setup({ notFoundPages: { "/de": "/de/nicht-gefunden/" } })
    await create("/de/nicht-gefunden/")
    expect(page("/de/404.html")!.pluginCreatorId).toBe("p0")
    expect(resolveNotFoundPages().notes).toEqual([])
  })

  it("notes the matchPath of a section's 404 page when it matches more than its sections", async () => {
    // the catch-all of its own section (i18n plugins): nothing to note
    setup({ notFoundPages: ["/de"] })
    await create("/de/404/", { matchPath: "/de/*" })
    expect(resolveNotFoundPages().notes).toEqual([])
    setup({ notFoundPages: ["/de"] })
    await create("/de/404/", { matchPath: "/de/de/*" })
    expect(resolveNotFoundPages().notes).toEqual([])

    // URLs outside the sections that use it lose the route
    setup({ notFoundPages: { "/de-at": "/de/404/" } })
    await create("/de/404/", { matchPath: "/de/*" })
    expect(computeMatchPaths()).toEqual([])
    expect(resolveNotFoundPages().notes).toEqual([
      `notFoundPages: "/de/404/" is the 404 page of "/de-at", so its matchPath "/de/*" is no client-only route: unknown URLs it matches outside "/de-at" get the 404 page of their section or /404.html (status 404) instead of "/de/404/". Add their section to notFoundPages to give them "/de/404/".`,
    ])
    // one note per page, naming all its sections
    setup({ notFoundPages: { "/de-at": "/de/404/", "/de-ch": "/de/404/" } })
    await create("/de/404/", { matchPath: "/:lang/*" })
    expect(resolveNotFoundPages().notes).toEqual([
      expect.stringMatching(
        /^notFoundPages: "\/de\/404\/" is the 404 page of "\/de-at", "\/de-ch", so its matchPath "\/:lang\/\*"/,
      ),
    ])
  })

  it("a section set to its <section>/404.html also has <section>/404/ (i18n plugins create both)", async () => {
    setup({ notFoundPages: { "/de": "/de/404.html" } })
    await createByOther("/de/404/", { matchPath: "/de/*" })
    await createByOther("/de/404.html")
    const { entries, notes, problems } = resolveNotFoundPages()
    expect(entries).toEqual([
      { prefix: "/de", path: "/de/404.html", source: "/de/404/", file: "de/404.html" },
    ])
    expect(notes).toEqual([])
    expect(problems).toEqual([])
    // the catch-all is no route: unknown /de/ URLs get status 404
    expect(notFoundPagePaths()).toEqual(new Set(["/de/404.html", "/de/404/"]))
    expect(computeMatchPaths()).toEqual([])
    expect(page("/de/404.html")!.pluginCreatorId).toBe("p1")
  })

  it("resolveNotFoundEntries: the entries alone (what develop resolves per request)", async () => {
    setup({ notFoundPages: ["/de", "/fr"] })
    await create("/de/404/")
    expect(resolveNotFoundEntries()).toEqual(resolveNotFoundPages().entries)
    expect(resolveNotFoundEntries()).toEqual([
      { prefix: "/de", path: "/de/404.html", source: "/de/404/", file: "de/404.html" },
    ])
    setup()
    expect(resolveNotFoundEntries()).toEqual([])
  })

  it("isKeptNotFoundMirror (develop): only prod-404-500's copies stay with their page", async () => {
    setup({ notFoundPages: ["/de"] })
    await create("/de/404/")
    const kept = (p: string) => p === "/de/404/"
    expect(isKeptNotFoundMirror(page("/de/404.html")!, kept)).toBe(true)
    expect(isKeptNotFoundMirror(page("/de/404.html")!, () => false)).toBe(false)
    expect(isKeptNotFoundMirror(page("/de/404/")!, () => true)).toBe(false)
    // a page of the site or another plugin at <section>/404.html goes when it isn't created again
    setup({ notFoundPages: ["/de"] })
    await createByOther("/de/404.html")
    await create("/de/404/")
    expect(page("/de/404.html")!.pluginCreatorId).toBe("p1")
    expect(isKeptNotFoundMirror(page("/de/404.html")!, kept)).toBe(false)
    // /404.html stays with /404/ whoever made it (Gatsby)
    await createByOther("/404.html")
    expect(isKeptNotFoundMirror(page("/404.html")!, (p) => p === "/404/")).toBe(true)
    expect(isKeptNotFoundMirror(page("/404.html")!, () => false)).toBe(false)
  })

  it("notFoundPagesManifest: what serve reads", async () => {
    setup()
    await create("/de/404/")
    await create("/404/")
    expect(notFoundPagesManifest()).toEqual({ version: 1, pages: [] })
    expect(notFoundPagePaths()).toEqual(new Set())
    expect(runtimeNotFoundPages()).toEqual([])
    expect(isNotFoundPage("/404.html")).toBe(true)
    expect(isNotFoundPage("/de/404/")).toBe(false)

    setup({ notFoundPages: { "/de": "/de/404/", "/de-at": "/de/404/", "/fr": "/fr/introuvable/" } })
    await create("/de/404/")
    await create("/fr/introuvable/")
    const manifest = notFoundPagesManifest()
    expect(manifest).toEqual({
      version: 1,
      pages: [
        { prefix: "/de-at", path: "/de-at/404.html", source: "/de/404/", file: "de-at/404.html" },
        { prefix: "/de", path: "/de/404.html", source: "/de/404/", file: "de/404.html" },
        { prefix: "/fr", path: "/fr/404.html", source: "/fr/introuvable/", file: "fr/404.html" },
      ],
    })
    expect(JSON.parse(JSON.stringify(manifest))).toEqual(manifest)

    setup({ notFoundPages: ["/de"], trailingSlash: "never" })
    await create("/de/404")
    expect(notFoundPagesManifest().pages).toEqual([
      { prefix: "/de", path: "/de/404.html", source: "/de/404", file: "de/404.html" },
    ])
  })
})

describe("computeMatchPaths with notFoundPages", () => {
  async function createPages() {
    await create("/de/404/", { matchPath: "/de/*" })
    await create("/de/about/")
    await create("/app/", { matchPath: "/app/*" })
    await create("/app/settings/")
    await create("/about/")
  }

  it("skips the matchPath of a section's 404 page (and the pages it would shadow)", async () => {
    setup({ notFoundPages: ["/de"] })
    await createPages()
    const routes = computeMatchPaths()
    expect(routes).toContainEqual({ path: "/app/", matchPath: "/app/*" })
    expect(routes).toContainEqual({ path: "/app/settings/", matchPath: "/app/settings" })
    for (const r of routes) expect(r.path).not.toMatch(/^\/de\//)
    expect(routes).toHaveLength(2)
  })

  it("is unchanged without the option", async () => {
    setup()
    await createPages()
    const routes = computeMatchPaths()
    expect(routes).toContainEqual({ path: "/de/404/", matchPath: "/de/*" })
    expect(routes).toContainEqual({ path: "/de/about/", matchPath: "/de/about" })
    expect(routes).toContainEqual({ path: "/app/", matchPath: "/app/*" })
    expect(routes).toContainEqual({ path: "/app/settings/", matchPath: "/app/settings" })
    expect(routes).toHaveLength(4)
    // static routes rank before their catch-alls
    const index = (p: string) => routes.findIndex((r) => r.path === p)
    expect(index("/de/about/")).toBeLessThan(index("/de/404/"))
    expect(index("/app/settings/")).toBeLessThan(index("/app/"))
  })

  it("keeps the matchPath of other 404-looking pages", async () => {
    setup({ notFoundPages: ["/de"] })
    await create("/de/404/")
    await create("/fr/404/", { matchPath: "/fr/*" })
    expect(computeMatchPaths()).toEqual([{ path: "/fr/404/", matchPath: "/fr/*" }])
  })
})

describe("reportNotFoundPages", () => {
  it("fails the build for a section without a page", async () => {
    setup({ notFoundPages: ["/de", "/fr"] })
    await create("/de/404/")
    await create("/404/")
    const error = vi.spyOn(reporter, "error").mockImplementation(() => {})
    const wasBuild = reporter.isBuild
    reporter.isBuild = true
    try {
      expect(() => reportNotFoundPages()).toThrow(PanicError)
      expect(() => reportNotFoundPages()).toThrow(
        /the section "\/fr" uses the 404 page "\/fr\/404\/", but no page has that path/,
      )
    } finally {
      reporter.isBuild = wasBuild
    }
    expect(reporter.isBuild).toBe(wasBuild)
    // develop: an error, no panic
    error.mockClear()
    expect(() => reportNotFoundPages()).not.toThrow()
    expect(error).toHaveBeenCalledTimes(1)
    expect(String(error.mock.calls[0]![0])).toMatch(/the section "\/fr" uses the 404 page/)
  })

  it("passes with every section's page, warning about notes", async () => {
    // (the catch-all of its own section is no note)
    setup({ notFoundPages: ["/de"] })
    await create("/de/404/", { matchPath: "/de/*" })
    await create("/404/")
    const quiet = vi.spyOn(reporter, "warn")
    reportNotFoundPages()
    expect(quiet).not.toHaveBeenCalled()
    quiet.mockRestore()

    setup({ notFoundPages: { "/de-at": "/de/404/" } })
    await create("/de/404/", { matchPath: "/de/*" })
    await create("/404/")
    const warn = vi.spyOn(reporter, "warn")
    const error = vi.spyOn(reporter, "error")
    const wasBuild = reporter.isBuild
    reporter.isBuild = true
    try {
      expect(() => reportNotFoundPages()).not.toThrow()
    } finally {
      reporter.isBuild = wasBuild
    }
    expect(error).not.toHaveBeenCalled()
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(
        /^notFoundPages: "\/de\/404\/" is the 404 page of "\/de-at", so its matchPath "\/de\/\*"/,
      ),
    ])
  })

  it("warns when the rest of the site has no 404 page", async () => {
    setup({ notFoundPages: ["/de", "/fr"] })
    await create("/de/404/")
    await create("/fr/404/")
    const warn = vi.spyOn(reporter, "warn")
    reportNotFoundPages()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toMatch(
      /^notFoundPages: there is no 404 page for the rest of the site \(src\/pages\/404\.js\)\. Unknown URLs outside "\/de", "\/fr" get/,
    )
  })

  it("without the option, hints at it when sections have 404 pages", async () => {
    setup()
    const info = vi.spyOn(reporter, "info")
    await create("/404/")
    await create("/blog/404-errors/")
    reportNotFoundPages()
    expect(info).not.toHaveBeenCalled()

    // a copy of /404/ (i18n plugins)
    await create("/de/404/")
    reportNotFoundPages()
    expect(info).toHaveBeenCalledTimes(1)
    expect(String(info.mock.calls[0]![0])).toBe(
      `There are 404 pages of site sections (/de), but unknown URLs in them get /404.html (or a page with a catch-all matchPath like "/de/*", with status 200), as in Gatsby. To give them their section's 404 page with status 404, add notFoundPages: ["/de"] to gatsby-config (README: "Multiple 404 pages"); notFoundPages: [] turns this hint off.`,
    )

    // a 404 page file, or the catch-all of its section; every section is listed
    info.mockClear()
    await create("/fr/be/404.html", { component: notFoundComponent })
    await create("/it/404/", { component: listComponent, matchPath: "/it/*" })
    for (let i = 0; i < 10; i++) await create(`/l${i}/404/`)
    reportNotFoundPages()
    const sections = ["/de", "/fr/be", "/it", ...Array.from({ length: 10 }, (_, i) => `/l${i}`)]
    expect(String(info.mock.calls[0]![0])).toContain(
      `add notFoundPages: ${JSON.stringify(sections.sort())} to gatsby-config`,
    )
  })

  it("the hint skips pages that only end in /404 (page 404 of a list, a post)", async () => {
    setup()
    const info = vi.spyOn(reporter, "info")
    await create("/404/")
    await create("/blog/page/404/", { component: listComponent })
    await create("/issues/404/", { component: listComponent, matchPath: "/issues/404" })
    await create("/posts/404.html", { component: listComponent })
    reportNotFoundPages()
    expect(info).not.toHaveBeenCalled()
    // without a root 404 page: only 404 page files and catch-alls
    setup()
    await create("/de/404/", { component: listComponent })
    reportNotFoundPages()
    expect(info).not.toHaveBeenCalled()
  })

  it("notFoundPages: [] turns the hint off", async () => {
    setup({ notFoundPages: [] })
    expect(store.getState().config.notFoundPages).toEqual([])
    await create("/404/")
    await create("/de/404/")
    const info = vi.spyOn(reporter, "info")
    const warn = vi.spyOn(reporter, "warn")
    reportNotFoundPages()
    expect(info).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(paths()).toEqual(["/404.html", "/404/", "/de/404/"])
  })

  it("is silent without the option and without section 404 pages", async () => {
    setup()
    await create("/404/")
    const info = vi.spyOn(reporter, "info")
    const warn = vi.spyOn(reporter, "warn")
    reportNotFoundPages()
    expect(info).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })
})
