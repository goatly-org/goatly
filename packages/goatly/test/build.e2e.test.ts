import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const site = path.resolve(import.meta.dirname, "../../../examples/blog")
const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const read = (p: string) => fs.readFileSync(path.join(site, "public", p), "utf8")
const envFile = path.join(site, "src/gatsby-graphql-env.d.ts")
// the package's bin script, run with node (on Windows node_modules/.bin only has .cmd/.ps1 shims)
const tsrs = path.resolve(import.meta.dirname, "../../../node_modules/tsrs/bin/tsrs")
/** the committed GraphQL types of the blog */
let committedEnv: string | undefined
/**
 * The generated types with the stat fields dev and ino of File/Directory nodes as Int. Their type is
 * inferred from the values (like in Gatsby): Int on Linux (where the committed file is generated),
 * Float where the volume serial number or the 64-bit file id doesn't fit in an int32 (Windows, or
 * some Linux file systems).
 */
const withIntDevIno = (env: string | undefined) =>
  env
    ?.replace(/('(dev|ino)': \{ name: '\2'; type: \{ kind: 'SCALAR'; name: )'Float'/g, "$1'Int'")
    .replace(
      /(\{ name: '(dev|ino)'; type: \{ kind: 'INPUT_OBJECT'; name: )'FloatQueryOperatorInput'/g,
      "$1'IntQueryOperatorInput'",
    )

describe("e2e: building the example blog with real Gatsby plugins", () => {
  afterAll(() => {
    // (a build that didn't write it again would leave the committed file deleted)
    if (committedEnv !== undefined && !fs.existsSync(envFile))
      fs.writeFileSync(envFile, committedEnv)
  })
  beforeAll(() => {
    // the committed file (the one on disk, where git is not available)
    try {
      committedEnv = execFileSync(
        "git",
        ["show", "HEAD:examples/blog/src/gatsby-graphql-env.d.ts"],
        {
          cwd: site,
          encoding: "utf8",
          stdio: "pipe",
        },
      )
    } catch {
      try {
        committedEnv = fs.readFileSync(envFile, "utf8")
      } catch {}
    }
    // the build writes it again (the test compares it with the committed one)
    fs.rmSync(envFile, { force: true })
    fs.rmSync(path.join(site, ".cache"), { recursive: true, force: true })
    fs.rmSync(path.join(site, "public"), { recursive: true, force: true })
    execFileSync(process.execPath, [bin, "build"], {
      cwd: site,
      stdio: "pipe",
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
  })

  it("renders pages from gatsby-source-filesystem + gatsby-transformer-remark data", () => {
    const html = read("blog/hello-world/index.html")
    expect(html).toContain("<h1>Hello World</h1>")
    expect(html).toContain("<strong>first post</strong>")
    expect(html).toContain("January 15, 2024")
  })

  it("puts Head export output and <html lang> into the document", () => {
    const html = read("about/index.html")
    expect(html).toMatch(/<html lang="en">/)
    const head = html.slice(0, html.indexOf("</head>"))
    expect(head).toContain("<title>About | goatly blog</title>")
    expect(head).toMatch(/<meta name="generator" content="goatly [^"]+"\/>/)
    expect(head).toContain(`<meta name="description" content="About page at /about/"/>`)
  })

  it("writes Gatsby compatible page-data with static query hashes", () => {
    const pageData = JSON.parse(read("page-data/blog/hello-world/page-data.json"))
    expect(pageData.componentChunkName).toBe("component---src-templates-blog-post-tsx")
    expect(pageData.path).toBe("/blog/hello-world/")
    expect(pageData.result.data.markdownRemark.frontmatter.title).toBe("Hello World")
    expect(pageData.result.pageContext.id).toBeTruthy()
    expect(pageData.staticQueryHashes.length).toBeGreaterThan(0)
    for (const hash of pageData.staticQueryHashes)
      expect(fs.existsSync(path.join(site, "public/page-data/sq/d", `${hash}.json`))).toBe(true)
  })

  it("creates pages for src/pages, client-only routes and 404 variants", () => {
    for (const p of [
      "index.html",
      "about/index.html",
      "app/[...]/index.html",
      "404.html",
      "404/index.html",
    ]) {
      expect(fs.existsSync(path.join(site, "public", p))).toBe(true)
    }
    expect(JSON.parse(read("page-data/app/[...]/page-data.json")).matchPath).toBe("/app/*")
  })

  it("runs onPostBuild of npm plugins (gatsby-plugin-sitemap) and copies static/", () => {
    expect(read("sitemap-0.xml")).toContain("https://example.com/blog/hello-world/")
    expect(fs.existsSync(path.join(site, "public/favicon.svg"))).toBe(true)
  })

  it("emits modulepreload hints and module scripts", () => {
    const html = read("index.html")
    expect(html).toMatch(/<link rel="modulepreload" href="\/assets\/[^"]+\.js"/)
    expect(html).toMatch(/<script type="module" src="\/assets\/app-[^"]+\.js"/)
    expect(html).toContain('window.pagePath="/"')
    // (develop's version of the data: not in a build)
    expect(html).not.toContain("___dataVersion")
  })

  it("writes chunk-map.json: the JS and CSS page components need beyond the client entry", () => {
    const chunkMap = JSON.parse(read("chunk-map.json")) as Record<string, string[]>
    const files = chunkMap["component---src-templates-blog-post-tsx"]!
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      expect(file).toMatch(/^\/assets\/.+\.(js|css)$/)
      expect(file).not.toMatch(/\/app-[^/]+\.js$/)
      expect(fs.existsSync(path.join(site, "public", file))).toBe(true)
    }
  })

  it("generates the GraphQL types of graphql() documents (gql.tada) into src/gatsby-graphql-env.d.ts", () => {
    // (written by the build: removed before it)
    expect(fs.existsSync(envFile)).toBe(true)
    const env = fs.readFileSync(envFile, "utf8")
    expect(env).toContain("interface GatsbyGraphQLTypes {")
    expect(env).toContain("'MarkdownRemarkFrontmatter': { kind: 'OBJECT';")
    // the fragment of the page query in src/templates/blog-post.tsx, global like in Gatsby
    expect(env).toMatch(/"PostLink": readonly \["fragment PostLink on MarkdownRemark \{/)
    // deterministic, and the committed file is up to date (commit it after changing the example)
    // (but for the OS-dependent stat fields dev and ino: Int or Float)
    expect(withIntDevIno(env)).toBe(withIntDevIno(committedEnv))
  })

  it("type checks the site with the generated types", () => {
    // a probe of the inferred types, in .cache (outside the site's tsconfig and the dev watcher)
    const dir = path.join(site, ".cache/typecheck")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({ extends: "../../tsconfig.json", include: ["probe.ts", "../../src"] }),
    )
    fs.writeFileSync(
      path.join(dir, "probe.ts"),
      `import type { ResultOf, VariablesOf } from "gatsby"
import type { pageQuery } from "../../src/templates/blog-post"
type Data = ResultOf<typeof pageQuery>
const title: string = ({} as Data).markdownRemark!.frontmatter!.title
const date: string | null = ({} as Data).markdownRemark!.frontmatter!.date
const slug: string = ({} as Data).previous!.fields!.slug!
const variables: VariablesOf<typeof pageQuery> = { id: "1", previousPostId: null }
// @ts-expect-error the title is a string
const wrong: number = ({} as Data).markdownRemark!.frontmatter!.title
`,
    )
    for (const project of [site, dir]) {
      try {
        execFileSync(process.execPath, [tsrs, "--noEmit", "-p", project], {
          cwd: site,
          encoding: "utf8",
          stdio: "pipe",
        })
      } catch (e: any) {
        throw new Error(`type errors in ${project}:\n${e.stdout}${e.stderr}`, { cause: e })
      }
    }
  })
})
