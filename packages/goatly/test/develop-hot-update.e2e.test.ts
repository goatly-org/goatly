import fs from "node:fs"
import path from "node:path"
import type { ChildProcess } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  chromium,
  createSite,
  freePort,
  newPage,
  removeSite,
  startDevelop,
  stopProcess,
} from "./e2e-helpers"

/**
 * Edits of page files while `gatsby develop` runs and a browser has the page open. The site's modules
 * import `gatsby`, whose runtime imports the pages: a hot update of a page must not load a second
 * copy of the runtime, nor of the site's modules that import it (their React contexts would be
 * other ones than those that gatsby-browser's providers have).
 */

const PORT = await freePort()

const indexPage = (text: string) => `import { useState } from "react"
import { useUser } from "../user"
export default function Index() {
  const [count, setCount] = useState(0)
  return (
    <>
      <h1>${text} for {useUser()}</h1>
      <button onClick={() => setCount(count + 1)}>{count}</button>
    </>
  )
}
`
// (React Refresh can't update a module that also exports something else than components)
const mixedPage = (text: string) => `export const helper = () => 1
export default function Mixed() {
  return <h1>${text}</h1>
}
`
const wrapRootElement = `import { UserProvider } from "./src/user"
export const wrapRootElement = ({ element }) => <UserProvider>{element}</UserProvider>
`

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "hot-update-site", private: true, type: "module" }),
  "gatsby-config.mjs": "export default {}\n",
  "gatsby-browser.jsx": wrapRootElement,
  "gatsby-ssr.jsx": wrapRootElement,
  "src/user.tsx": `import { createContext, useContext } from "react"
import { navigate } from "gatsby"
const Context = createContext<string | undefined>(undefined)
export function UserProvider({ children }) {
  return <Context.Provider value="Ada">{children}</Context.Provider>
}
export const signOut = () => navigate("/")
export function useUser() {
  const user = useContext(Context)
  if (!user) throw new Error("useUser must be used within a UserProvider")
  return user
}
`,
  "src/pages/index.tsx": indexPage("hello"),
  "src/pages/mixed.tsx": mixedPage("first"),
}

describe.skipIf(!chromium)("e2e: hot updates of page files in develop", () => {
  let dir: string
  let child: ChildProcess | undefined
  let browser: any

  beforeAll(async () => {
    dir = createSite("hot-update", { files })
    child = await startDevelop(dir, { port: PORT })
    browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
    await stopProcess(child)
    removeSite(dir)
  })

  const write = (file: string, content: string) => fs.writeFileSync(path.join(dir, file), content)
  const open = async (pathname: string) => {
    const { page, errors } = await newPage(browser)
    await page.goto(`http://localhost:${PORT}${pathname}`, { waitUntil: "networkidle" })
    return { page, errors, h1: () => page.locator("h1").textContent() }
  }

  it("shows an edit of a page whose modules import gatsby, and keeps its state", async () => {
    const { page, errors, h1 } = await open("/")
    expect(await h1()).toBe("hello for Ada")
    await page.click("button")
    const requests: string[] = []
    page.on("request", (request: any) => requests.push(new URL(request.url()).pathname))

    for (const text of ["edited", "edited again"]) {
      write("src/pages/index.tsx", indexPage(text))
      await expect.poll(h1, { timeout: 15_000 }).toBe(`${text} for Ada`)
    }
    expect(await page.locator("button").textContent()).toBe("1")
    // only the page is loaded again
    expect(requests.filter((file) => /\.[jt]sx?$/.test(file))).toEqual([
      "/src/pages/index.tsx",
      "/src/pages/index.tsx",
    ])
    expect(errors).toEqual([])
    await page.close()
  })

  it("shows an edit of a page that React Refresh can't update", async () => {
    const { page, errors, h1 } = await open("/mixed/")
    expect(await h1()).toBe("first")
    write("src/pages/mixed.tsx", mixedPage("second"))
    await expect.poll(h1, { timeout: 15_000 }).toBe("second")
    expect(errors).toEqual([])
    await page.close()
  })

  it("navigates to a page whose file was added while the site is open", async () => {
    const { page, errors, h1 } = await open("/mixed/")
    write("src/pages/added.tsx", "export default () => <h1>added</h1>\n")
    const status = async () => (await fetch(`http://localhost:${PORT}/added/`)).status
    await expect.poll(status, { timeout: 15_000 }).toBe(200)
    await page.waitForLoadState("networkidle")
    await expect
      .poll(
        async () => {
          await page.evaluate(() => (window as any).___navigate("/added/"))
          return h1()
        },
        { timeout: 15_000 },
      )
      .toBe("added")
    expect(errors).toEqual([])
    await page.close()
  })
})
