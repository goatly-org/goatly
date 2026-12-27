import { describe, expect, it } from "vitest"
import { withNotFoundRules } from "../src/node/adapter/not-found-rules"
import type { Route } from "../src/node/adapter/types"

const file = (path: string): Route => ({
  path,
  type: "static",
  filePath: "public/a.html",
  headers: [],
})
const redirect = (path: string, toPath: string, status: number): Route => ({
  path,
  type: "redirect",
  toPath,
  status,
  ignoreCase: true,
  headers: [],
})
const sections = [
  { prefix: "/de/at", path: "/de/at/404.html" },
  { prefix: "/de", path: "/de/404.html", source: "/de/404/" },
]
const pathsOf = (routes: Route[]) => routes.map((r) => r.path)

describe("the rules for the 404 pages of sections", () => {
  it("come after all that wins over the 404 pages, with the path prefix", () => {
    const routes = [file("/docs/de/app/*"), file("/docs/:lang/*"), redirect("/docs/*", "/new", 301)]
    const all = withNotFoundRules(routes, sections, "/docs")
    expect(pathsOf(all)).toEqual([...pathsOf(routes), "/docs/de/at/*", "/docs/de/*"])
    expect(all.at(-1)).toMatchObject({
      type: "redirect",
      toPath: "/docs/de/404.html",
      status: 404,
    })
  })

  it("come before a 404 page the site sets for all URLs", () => {
    const routes = [file("/"), redirect("/*", "/404.html", 404)]
    expect(pathsOf(withNotFoundRules(routes, sections, ""))).toEqual([
      "/",
      "/de/at/*",
      "/de/*",
      "/*",
    ])
  })
})
