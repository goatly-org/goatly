import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { stopProcess, waitForOutput } from "./e2e-helpers"

/**
 * Page files added or removed while `gatsby develop` runs. Develop then runs createPagesStatefully
 * again (gatsby-plugin-page-creator creates the pages of src/pages there), followed by its
 * createPages refresh, which deletes the pages createPages didn't create again – the stateful ones
 * must not be among them.
 */

const pkgDir = path.resolve(import.meta.dirname, "..")
const bin = path.join(pkgDir, "bin/little-gatsby.js")
const PORT = 9361

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "page-files-site", private: true, type: "module" }),
  "gatsby-config.mjs": 'export default { trailingSlash: "always" }\n',
  // a page from createPages, next to the ones of src/pages
  "gatsby-node.mjs": `import path from "node:path"
export const createPages = ({ actions }) => {
  actions.createPage({ path: "/templated/", component: path.resolve("src/templates/page.tsx") })
}
`,
  "src/templates/page.tsx": "export default function Templated() { return <h1>templated</h1> }\n",
  "src/pages/index.tsx": "export default function Index() { return <h1>index</h1> }\n",
  "src/pages/about.tsx": "export default function About() { return <h1>about</h1> }\n",
}

function createSite(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-page-files-"))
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

describe("e2e: develop with page files added and removed", () => {
  let dir: string
  let child: ChildProcess | undefined
  const status = async (pathname: string) =>
    (await fetch(`http://localhost:${PORT}${pathname}`, { headers: { accept: "text/html" } }))
      .status
  const statuses = async (...pathnames: string[]) =>
    Object.fromEntries(await Promise.all(pathnames.map(async (p) => [p, await status(p)])))

  beforeAll(async () => {
    dir = createSite()
    child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
      cwd: dir,
      stdio: "pipe",
    })
    await waitForOutput(child, "/___graphql", "dev server")
  })
  afterAll(async () => {
    await stopProcess(child)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("keeps serving the other pages and serves the added page until its file is removed", async () => {
    expect(await statuses("/", "/about/", "/templated/", "/added/")).toEqual({
      "/": 200,
      "/about/": 200,
      "/templated/": 200,
      "/added/": 404,
    })

    const added = path.join(dir, "src/pages/added.tsx")
    fs.writeFileSync(added, "export default function Added() { return <h1>added</h1> }\n")
    await expect.poll(() => status("/added/"), { timeout: 15_000 }).toBe(200)
    expect(await statuses("/", "/about/", "/templated/")).toEqual({
      "/": 200,
      "/about/": 200,
      "/templated/": 200,
    })

    fs.rmSync(added)
    await expect.poll(() => status("/added/"), { timeout: 15_000 }).toBe(404)
    expect(await statuses("/", "/about/", "/templated/")).toEqual({
      "/": 200,
      "/about/": 200,
      "/templated/": 200,
    })
  })
})
