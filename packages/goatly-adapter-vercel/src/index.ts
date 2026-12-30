import fs from "node:fs"
import path from "node:path"
import type { IAdapter } from "goatly"
import { createRoutes } from "./routes"

/** Vercel's limit on the Hobby and Pro plans: https://vercel.com/docs/limits */
const MAX_ROUTES = 2048

/** Hard links the files of `from` in `to`: no time and space for a copy of a large site */
function linkDirectory(from: string, to: string) {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) linkDirectory(source, target)
    else if (entry.isSymbolicLink())
      fs.cpSync(source, target, { recursive: true, dereference: true })
    else
      try {
        fs.linkSync(source, target)
      } catch {
        // (another file system, or one without hard links)
        fs.copyFileSync(source, target)
      }
  }
}

/** The 404 pages of the site's sections (`notFoundPages`), and `/404.html` for all other paths */
function findNotFoundPages(): Array<{ prefix: string; file: string }> {
  let pages: Array<{ prefix: string; file: string }> = []
  try {
    pages = JSON.parse(fs.readFileSync(".cache/not-found-pages.json", "utf8")).pages
  } catch {}
  if (fs.existsSync("public/404.html")) pages.push({ prefix: "/", file: "404.html" })
  return pages
}

/**
 * Writes the build as Vercel's Build Output API wants it (`.vercel/output`): with it, Vercel applies
 * the headers, redirects, client-only routes and 404 pages of the site.
 *
 * There is no `cache` here, on purpose: Vercel keeps `.cache` and `public` between the builds of a
 * site with "gatsby" in its package.json. A `cache` in config.json would replace its own list, which
 * has node_modules, too.
 */
export default function vercel(): IAdapter {
  return {
    name: "@goatly/adapter-vercel",
    // (Vercel's own plugin for Gatsby: it writes the same files, without the headers)
    config: () => ({ pluginsToDisable: ["@vercel/gatsby-plugin-vercel-builder"] }),
    adapt(context) {
      const { reporter } = context
      const { routes, prefix, warnings } = createRoutes({
        routesManifest: context.routesManifest,
        headerRoutes: context.headerRoutes,
        headerRules: context.headerRules,
        trailingSlash: context.trailingSlash,
        notFoundPages: findNotFoundPages(),
      })
      if (routes.length > MAX_ROUTES)
        warnings.push(
          `The site needs ${routes.length} routes (redirects, header rules, and client-only routes). Vercel allows ${MAX_ROUTES} on the Hobby and Pro plans. For many redirects, use its bulk redirects: https://vercel.com/docs/routing/redirects/bulk-redirects`,
        )
      for (const warning of warnings) reporter.warn(`@goatly/adapter-vercel: ${warning}`)

      const output = path.join(".vercel", "output")
      // (only these two: `vercel build` has files of its own there)
      const files = path.join(output, "static")
      fs.rmSync(files, { recursive: true, force: true })
      linkDirectory("public", path.join(files, prefix))
      fs.writeFileSync(
        path.join(output, "config.json"),
        `${JSON.stringify({ version: 3, routes }, null, 2)}\n`,
      )
    },
  }
}
