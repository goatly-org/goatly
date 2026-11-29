import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * `graphql()` documents (gql.tada's form) in a TypeScript site: compiled away in develop and build,
 * and src/gatsby-graphql-env.d.ts regenerated when the fragments or the schema change in develop.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")
const PORT = 9371

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "typed-graphql-site", private: true, type: "module" }),
  "tsconfig.json": JSON.stringify({
    compilerOptions: {
      target: "ES2023",
      lib: ["ES2024", "DOM"],
      module: "preserve",
      moduleResolution: "bundler",
      jsx: "react-jsx",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
      // the React types of little-gatsby's workspace (the site links node_modules without them)
      paths: {
        react: [path.join(pkgDir, "node_modules/@types/react")],
        "react/*": [path.join(pkgDir, "node_modules/@types/react/*")],
      },
    },
    include: ["src"],
  }),
  "gatsby-config.mjs": `export default { siteMetadata: { title: "Typed" }, trailingSlash: "always" }\n`,
  // books from books.json, whose fields can change (POST /__refresh sources them again)
  "gatsby-node.mjs": `import fs from "node:fs"
export const sourceNodes = ({ actions, createNodeId, createContentDigest }) => {
  for (const book of JSON.parse(fs.readFileSync("books.json", "utf8")))
    actions.createNode({ ...book, id: createNodeId(book.title), internal: { type: "Book", contentDigest: createContentDigest(book) } })
}
`,
  "books.json": JSON.stringify([{ title: "Dune", pages: 412 }]),
  "src/fragments.ts": `import { graphql } from "gatsby"
export const BookFields = graphql(\`fragment BookFields on Book { title pages }\`)
`,
  "src/pages/index.tsx": `import { graphql, useStaticQuery, type PageProps, type ResultOf } from "gatsby"
function Title() {
  const data = useStaticQuery(graphql(\`query SiteTitle { site { siteMetadata { title } } }\`))
  return <h1>{data.site!.siteMetadata!.title}</h1>
}
export default function Index({ data }: PageProps<ResultOf<typeof query>>) {
  return (
    <main>
      <Title />
      {data.allBook.nodes.map((book) => (
        <p key={book.title}>{book.title}: {book.pages} pages</p>
      ))}
    </main>
  )
}
export const query = graphql(\`query Books { allBook { nodes { ...BookFields } } }\`)
`,
}

function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-typed-graphql-"))
  fs.symlinkSync(
    fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
    path.join(dir, "node_modules"),
    "dir",
  )
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

describe("e2e: graphql() documents and their generated types", () => {
  let dir: string
  let child: ChildProcess | undefined
  const env = () => {
    try {
      return fs.readFileSync(path.join(dir, "src/gatsby-graphql-env.d.ts"), "utf8")
    } catch {
      return ""
    }
  }
  const html = async (pathname: string) =>
    (
      await fetch(`http://localhost:${PORT}${pathname}`, { headers: { accept: "text/html" } })
    ).text()

  beforeAll(async () => {
    dir = createSite()
    child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, ENABLE_GATSBY_REFRESH_ENDPOINT: "true" },
    })
    await waitForOutput(child, "/___graphql", "dev server")
  })
  afterAll(async () => {
    await stopProcess(child)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("compiles graphql() page and static queries in develop", async () => {
    const page = await html("/")
    expect(page).toContain("<h1>Typed</h1>")
    expect(page).toContain("Dune<!-- -->: <!-- -->412<!-- --> pages")
  })

  it("generates src/gatsby-graphql-env.d.ts with the schema and the fragments", () => {
    expect(env()).toContain("'Book': { kind: 'OBJECT'; name: 'Book';")
    expect(env()).toContain(`"BookFields": readonly ["fragment BookFields on Book {`)
  })

  it("updates it when fragments change", async () => {
    fs.writeFileSync(
      path.join(dir, "src/more-fragments.ts"),
      `import { graphql } from "gatsby"\nexport const Short = graphql(\`fragment ShortBook on Book { title }\`)\n`,
    )
    await expect.poll(() => env(), { timeout: 15_000 }).toContain(`"ShortBook": readonly [`)
  })

  it("updates it when the schema changes", async () => {
    expect(env()).not.toContain("'author'")
    fs.writeFileSync(
      path.join(dir, "books.json"),
      JSON.stringify([{ title: "Dune", pages: 412, author: "Frank Herbert" }]),
    )
    const refresh = await fetch(`http://localhost:${PORT}/__refresh`, { method: "POST" })
    expect(refresh.status).toBe(200)
    await expect.poll(() => env(), { timeout: 15_000 }).toContain("'author': { name: 'author';")
  })

  it("type checks the site with them", () => {
    // the package's bin script, run with node (on Windows node_modules/.bin only has .cmd/.ps1 shims)
    const tsrs = path.resolve(pkgDir, "../../node_modules/tsrs/bin/tsrs")
    fs.writeFileSync(
      path.join(dir, "src/check.ts"),
      `import { graphql, useStaticQuery, type ResultOf } from "gatsby"
import type { query } from "./pages/index"
const pages: number | null = ({} as ResultOf<typeof query>).allBook.nodes[0]!.pages
const author: string | null = useStaticQuery(graphql(\`{ book { author ...ShortBook } }\`)).book!.author
// @ts-expect-error a number
const wrong: string = ({} as ResultOf<typeof query>).allBook.nodes[0]!.pages!
`,
    )
    try {
      execFileSync(process.execPath, [tsrs, "--noEmit", "-p", "."], {
        cwd: dir,
        encoding: "utf8",
        stdio: "pipe",
      })
    } catch (e: any) {
      throw new Error(`type errors:\n${e.stdout}${e.stderr}`, { cause: e })
    }
  })
})
