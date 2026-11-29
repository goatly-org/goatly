import { describe, expect, it } from "vitest"
import {
  compareNotFoundEntries,
  inNotFoundSection,
  isNotFoundPageFor,
  isNotFoundPageIn,
  isNotFoundPageUrl,
  matchNotFoundEntries,
  notFoundCandidates,
  notFoundLookupPath,
  ROOT_NOT_FOUND_PAGE,
  samePagePath,
  type NotFoundEntry,
} from "../src/runtime/not-found"

const DE: NotFoundEntry = { prefix: "/de", path: "/de/404.html", source: "/de/404/" }
const SHOP: NotFoundEntry = { prefix: "/de/shop", path: "/de/shop/404.html" }
const AT: NotFoundEntry = { prefix: "/de-at", path: "/de-at/404.html" }
const UEBER: NotFoundEntry = { prefix: "/über", path: "/über/404.html" }
const entries = [DE, UEBER, SHOP, AT].sort(compareNotFoundEntries)

describe("compareNotFoundEntries", () => {
  it("sorts the longest prefix first, then alphabetically", () => {
    expect(entries.map((e) => e.prefix)).toEqual(["/de/shop", "/de-at", "/über", "/de"])
    const sorted = [{ prefix: "/fr" }, { prefix: "/de" }, { prefix: "/a/b" }, { prefix: "/at" }]
    expect(sorted.sort(compareNotFoundEntries).map((e) => e.prefix)).toEqual([
      "/a/b",
      "/at",
      "/de",
      "/fr",
    ])
    expect(compareNotFoundEntries({ prefix: "/de" }, { prefix: "/de" })).toBe(0)
  })
})

describe("notFoundCandidates / matchNotFoundEntries", () => {
  it.each([
    ["/de", ["/de/404.html", "/404.html"]],
    ["/de/", ["/de/404.html", "/404.html"]],
    ["/de/x", ["/de/404.html", "/404.html"]],
    ["/de/a/b", ["/de/404.html", "/404.html"]],
    ["/de/100%", ["/de/404.html", "/404.html"]],
    ["/de/shop", ["/de/shop/404.html", "/de/404.html", "/404.html"]],
    ["/de/shop/x", ["/de/shop/404.html", "/de/404.html", "/404.html"]],
    ["/de/shopping", ["/de/404.html", "/404.html"]],
    ["/de-at/x", ["/de-at/404.html", "/404.html"]],
    ["/über/x", ["/über/404.html", "/404.html"]],
    // whole segments, case-sensitive, decoded paths only
    ["/deutsch/x", ["/404.html"]],
    ["/de-ch/x", ["/404.html"]],
    ["/DE/x", ["/404.html"]],
    ["/%C3%BCber/x", ["/404.html"]],
    ["/", ["/404.html"]],
  ])("%s -> %j", (pathname, expected) => {
    expect(notFoundCandidates(entries, pathname)).toEqual(expected)
  })

  it("returns the matching entries themselves, most specific first", () => {
    const withFile = entries.map((e) => ({ ...e, file: `${e.prefix.slice(1)}/404.html` }))
    const matched = matchNotFoundEntries(withFile, "/de/shop/x")
    expect(matched.map((e) => e.prefix)).toEqual(["/de/shop", "/de"])
    expect(matched[0]).toBe(withFile[0])
    expect(matched[1]!.file).toBe("de/404.html")
    expect(matchNotFoundEntries(withFile, "/deutsch")).toEqual([])
  })

  it("without sections, always the root 404 page", () => {
    expect(notFoundCandidates([], "/de/x")).toEqual([ROOT_NOT_FOUND_PAGE])
    expect(notFoundCandidates([], "/")).toEqual(["/404.html"])
    expect(matchNotFoundEntries([], "/de/x")).toEqual([])
  })

  it("lists each page once (a section may use the root 404 page)", () => {
    const sections = [
      { prefix: "/x/y", path: "/x/404.html" },
      { prefix: "/x", path: "/x/404.html" },
      { prefix: "/z", path: "/404.html" },
    ]
    expect(notFoundCandidates(sections, "/x/y/z")).toEqual(["/x/404.html", "/404.html"])
    expect(notFoundCandidates(sections, "/z/a")).toEqual(["/404.html"])
  })
})

describe("inNotFoundSection", () => {
  it("matches the section itself and paths below it", () => {
    expect(inNotFoundSection("/de", "/de")).toBe(true)
    expect(inNotFoundSection("/de", "/de/")).toBe(true)
    expect(inNotFoundSection("/de", "/de/a/b")).toBe(true)
    expect(inNotFoundSection("/de", "/deutsch")).toBe(false)
    expect(inNotFoundSection("/de", "/de-at/x")).toBe(false)
    expect(inNotFoundSection("/de", "/")).toBe(false)
    expect(inNotFoundSection("/de/shop", "/de")).toBe(false)
  })
})

describe("notFoundLookupPath", () => {
  it("drops query and hash", () => {
    expect(notFoundLookupPath("/de/x?a=1#h")).toBe("/de/x")
    expect(notFoundLookupPath("/de/x#h?a=1")).toBe("/de/x")
    expect(notFoundLookupPath("/de/x/?")).toBe("/de/x/")
    expect(notFoundLookupPath("/?a=/de/x")).toBe("/")
  })

  it("strips the base path (pathPrefix) on segment boundaries", () => {
    expect(notFoundLookupPath("/prefix", "/prefix")).toBe("/")
    expect(notFoundLookupPath("/prefix/", "/prefix")).toBe("/")
    expect(notFoundLookupPath("/prefix?x=1", "/prefix")).toBe("/")
    expect(notFoundLookupPath("/prefix/de/x", "/prefix")).toBe("/de/x")
    expect(notFoundLookupPath("/prefix/de/x?y#z", "/prefix")).toBe("/de/x")
    expect(notFoundLookupPath("/prefixed/x", "/prefix")).toBe("/prefixed/x")
    expect(notFoundLookupPath("/other/x", "/prefix")).toBe("/other/x")
    expect(notFoundLookupPath("/prefix/de/x", "")).toBe("/prefix/de/x")
  })

  it("decodes once, and keeps malformed escapes", () => {
    expect(notFoundLookupPath("/%C3%BCber/x")).toBe("/über/x")
    expect(notFoundLookupPath("/prefix/%C3%BCber/", "/prefix")).toBe("/über/")
    expect(notFoundLookupPath("/de/%2541")).toBe("/de/%41")
    expect(notFoundLookupPath("/de/a%20b")).toBe("/de/a b")
    expect(() => notFoundLookupPath("/de/100%")).not.toThrow()
    expect(notFoundLookupPath("/de/100%")).toBe("/de/100%")
    expect(notFoundLookupPath("/de/%E0%A4%A?x")).toBe("/de/%E0%A4%A")
    expect(notFoundCandidates(entries, notFoundLookupPath("/%C3%BCber/x"))).toEqual([
      "/über/404.html",
      "/404.html",
    ])
  })
})

describe("samePagePath", () => {
  it("ignores a trailing slash only", () => {
    expect(samePagePath("/de/404/", "/de/404")).toBe(true)
    expect(samePagePath("/de/404", "/de/404")).toBe(true)
    expect(samePagePath("/", "/")).toBe(true)
    expect(samePagePath("/de/404.html", "/de/404/")).toBe(false)
    expect(samePagePath("/de/404/", "/DE/404/")).toBe(false)
    expect(samePagePath(undefined, "/de/404/")).toBe(false)
    expect(samePagePath("/de/404/", undefined)).toBe(false)
    expect(samePagePath(undefined, undefined)).toBe(false)
  })
})

describe("isNotFoundPageIn", () => {
  it("the root 404 page is the literal /404.html", () => {
    expect(isNotFoundPageIn([], "/404.html")).toBe(true)
    expect(isNotFoundPageIn([], "/404/")).toBe(false)
    expect(isNotFoundPageIn([], "/404")).toBe(false)
    expect(isNotFoundPageIn([], "/de/404.html")).toBe(false)
    expect(isNotFoundPageIn(entries, "/404.html")).toBe(true)
    expect(isNotFoundPageIn(entries, "/404/")).toBe(false)
  })

  it("a section's page and its source, with or without trailing slash", () => {
    expect(isNotFoundPageIn(entries, "/de/404.html")).toBe(true)
    expect(isNotFoundPageIn(entries, "/de/404/")).toBe(true)
    expect(isNotFoundPageIn(entries, "/de/404")).toBe(true)
    expect(isNotFoundPageIn(entries, "/de/shop/404.html")).toBe(true)
    expect(isNotFoundPageIn(entries, "/über/404.html")).toBe(true)
    // no source configured for /de/shop
    expect(isNotFoundPageIn(entries, "/de/shop/404/")).toBe(false)
    expect(isNotFoundPageIn(entries, "/de/x/")).toBe(false)
    expect(isNotFoundPageIn(entries, "/fr/404.html")).toBe(false)
    expect(isNotFoundPageIn(entries, "/de/")).toBe(false)
  })
})

describe("isNotFoundPageFor", () => {
  it("only the page of the most specific section containing the URL", () => {
    expect(isNotFoundPageFor(entries, "/de/404.html", "/de/x")).toBe(true)
    expect(isNotFoundPageFor(entries, "/de/404/", "/de/x")).toBe(true)
    expect(isNotFoundPageFor(entries, "/de/404", "/de")).toBe(true)
    expect(isNotFoundPageFor(entries, "/404.html", "/de/x")).toBe(false)
    expect(isNotFoundPageFor(entries, "/de-at/404.html", "/de/x")).toBe(false)
    expect(isNotFoundPageFor(entries, "/de/shop/404.html", "/de/shop/x")).toBe(true)
    expect(isNotFoundPageFor(entries, "/de/404.html", "/de/shop/x")).toBe(false)
    expect(isNotFoundPageFor(entries, "/de-at/404.html", "/de-at")).toBe(true)
  })

  it("the root 404 page for URLs outside every section", () => {
    expect(isNotFoundPageFor(entries, "/404.html", "/deutsch/x")).toBe(true)
    expect(isNotFoundPageFor(entries, "/404.html", "/")).toBe(true)
    expect(isNotFoundPageFor(entries, "/404/", "/x")).toBe(false)
    expect(isNotFoundPageFor(entries, "/de/404.html", "/deutsch/x")).toBe(false)
    expect(isNotFoundPageFor([], "/404.html", "/de/x")).toBe(true)
    expect(isNotFoundPageFor([], "/de/404.html", "/de/x")).toBe(false)
  })
})

describe("isNotFoundPageUrl", () => {
  it("the URLs of the 404 page itself: its path, …/404/ of …/404.html, a section's page", () => {
    expect(isNotFoundPageUrl([], "/404.html", "/404.html")).toBe(true)
    expect(isNotFoundPageUrl([], "/404.html", "/404")).toBe(true)
    expect(isNotFoundPageUrl([], "/404.html", "/404/")).toBe(true)
    expect(isNotFoundPageUrl(entries, "/de/404.html", "/de/404")).toBe(true)
    expect(isNotFoundPageUrl(entries, "/de/404.html", "/de/404/")).toBe(true)
    expect(isNotFoundPageUrl(entries, "/de/404/", "/de/404.html")).toBe(true)
    expect(isNotFoundPageUrl(entries, "/de/shop/404.html", "/de/shop/404")).toBe(true)
    // a section's configured page under another name
    const named: NotFoundEntry = { prefix: "/fr", path: "/fr/404.html", source: "/fr/introuvable/" }
    expect(isNotFoundPageUrl([named], "/fr/404.html", "/fr/introuvable")).toBe(true)
    expect(isNotFoundPageUrl([named], "/fr/introuvable/", "/fr/404.html")).toBe(true)
  })

  it("not unknown URLs", () => {
    expect(isNotFoundPageUrl([], "/404.html", "/missing")).toBe(false)
    expect(isNotFoundPageUrl([], "/404.html", "/de/404")).toBe(false)
    expect(isNotFoundPageUrl(entries, "/de/404.html", "/de/missing")).toBe(false)
    expect(isNotFoundPageUrl(entries, "/de/404.html", "/404")).toBe(false)
    expect(isNotFoundPageUrl(entries, "/404.html", "/de/404")).toBe(false)
    expect(isNotFoundPageUrl(entries, "/de/404.html", "/de")).toBe(false)
  })
})
