import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { chromium, newPage, removeSite, stopProcess, waitForOutput, freePort } from "./e2e-helpers"

/**
 * develop announces data updates over Vite's websocket, and the open pages load their data again.
 * Vite's client drops the events that arrive before anything listens, and a page starts from the
 * data inlined in its document: a page whose data changed while it was still loading asks for the
 * data's version once it listens, and shows the new data.
 */

const bin = path.resolve(import.meta.dirname, "../bin/goatly.js")
const PORT = await freePort()

const files: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "develop-data-update-site",
    private: true,
    type: "module",
  }),
  "gatsby-config.js": `export default {}\n`,
  "gatsby-node.js": `import fs from "node:fs"
export const sourceNodes = ({ actions, createContentDigest }) => {
  const label = JSON.parse(fs.readFileSync("label.json", "utf8"))
  actions.createNode({ ...label, id: "label", internal: { type: "Label", contentDigest: createContentDigest(label) } })
}
`,
  "gatsby-browser.js": `export const onInitialClientRender = () => {
  window.__rendered = true
}
`,
  "label.json": JSON.stringify({ title: "one" }),
  "src/pages/index.tsx": `import { graphql } from "gatsby"
export default function Index({ data }: any) {
  return <h1>{data.label.title}</h1>
}
export const query = graphql\`
  {
    label {
      title
    }
  }
\`
`,
}

describe("e2e: develop data updates", () => {
  let dir: string
  let child: ChildProcess | undefined
  let browser: any
  const url = (pathname: string) => `http://localhost:${PORT}${pathname}`
  const setTitle = async (title: string) => {
    fs.writeFileSync(path.join(dir, "label.json"), JSON.stringify({ title }))
    expect((await fetch(url("/__refresh"), { method: "POST" })).status).toBe(200)
  }
  /** a page with its errors and the page data it requested */
  const open = async () => {
    const { page, errors } = await newPage(browser, { warnings: true })
    const pageDataRequests: string[] = []
    page.on("request", (request: any) => {
      if (request.url().includes("/page-data/")) pageDataRequests.push(request.url())
    })
    return { page, errors, pageDataRequests }
  }

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "goatly-develop-data-update-"))
    fs.symlinkSync(
      fs.realpathSync(path.join(import.meta.dirname, "fixtures/kitchen-sink/node_modules")),
      path.join(dir, "node_modules"),
      "dir",
    )
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), content)
    }
    child = spawn(process.execPath, [bin, "develop", "-p", String(PORT)], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, ENABLE_GATSBY_REFRESH_ENDPOINT: "true" },
    })
    await waitForOutput(child, "/___graphql", "dev server")
    if (chromium) browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
    await stopProcess(child)
    if (dir) removeSite(dir)
  })

  it("inlines the data's version with the page data", async () => {
    const html = await (await fetch(url("/"), { headers: { accept: "text/html" } })).text()
    expect(html).toMatch(/window\.___pageData=.*window\.___dataVersion=\d+;/)
  })

  it.skipIf(!chromium)("doesn't load the data again when it hasn't changed", async () => {
    const { page, errors, pageDataRequests } = await open()
    // the answer to the page's question (no update is announced meanwhile)
    const answered = new Promise<void>((resolve) => {
      page.on("websocket", (socket: any) =>
        socket.on("framereceived", (frame: any) => {
          if (String(frame.payload).includes("goatly:data-update")) resolve()
        }),
      )
    })
    await page.goto(url("/"))
    await page.waitForFunction(() => (window as any).__rendered === true)
    await answered
    // (one more round trip: a refresh would have requested the page data by then)
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(pageDataRequests).toEqual([])
    expect(await page.textContent("h1")).toBe("one")
    // an update while it is open: the page shows it
    await setTitle("two")
    await page.waitForSelector("h1:text-is('two')", { timeout: 20_000 })
    expect(errors).toEqual([])
    await page.close()
  })

  it.skipIf(!chromium)("shows data that changed while the page loaded", async () => {
    // (the data the page is served with)
    await setTitle("two")
    // the client entry is held back until the update has been announced: the page hydrates from
    // the data inlined in its document, which is older
    const { page, errors } = await open()
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    await page.route(/\/runtime\/client-entry\.js/, async (route: any) => {
      await held
      await route.continue()
    })
    let connected!: () => void
    const clientConnected = new Promise<void>((resolve) => (connected = resolve))
    const announced = new Promise<void>((resolve) => {
      page.on("websocket", (socket: any) =>
        socket.on("framereceived", (frame: any) => {
          const payload = String(frame.payload)
          if (payload.includes(`"type":"connected"`)) connected()
          if (payload.includes("goatly:data-update")) resolve()
        }),
      )
    })
    await page.goto(url("/"), { waitUntil: "commit" })
    // (an update sent before Vite's client connects never reaches the page)
    await clientConnected
    await page.waitForSelector("h1:text-is('two')")
    await setTitle("three")
    await announced
    release()
    await page.waitForFunction(() => (window as any).__rendered === true)
    await page.waitForSelector("h1:text-is('three')", { timeout: 20_000 })
    expect(errors).toEqual([])
    await page.close()
  })
})
