import fs from "node:fs"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { execFile } from "./exec"
import { bin, createSite, removeSite } from "./e2e-helpers"

/**
 * CSS Modules export their class names as in Gatsby 5 (css-loader's `exportLocalsConvention:
 * "dashesOnly"`): dashes are camelCased (`.copy-wrapper` is `copyWrapper`) and the dashed name is
 * not exported. Sites import them by name (`import { copyWrapper }`), which Vite's default (the
 * names as they are) fails to build.
 */

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "css-modules-site", private: true, type: "module" }),
  "gatsby-config.mjs": "export default {}\n",
  "src/button.module.css": `.copy-wrapper { color: red }
.copy--success { color: green }
.snake_case { color: blue }
.plain { color: black }
`,
  "src/pages/index.tsx": `import { copyWrapper } from "../button.module.css"
import * as styles from "../button.module.css"
// (Vite also has a default export, with every name: Gatsby has none)
const named = Object.keys(styles).filter((name) => name !== "default").sort()
const all = Object.keys(styles.default).sort()
export default function Index() {
  return <div id="wrapper" className={copyWrapper} data-named={named.join(" ")} data-all={all.join(" ")} />
}
`,
}

describe("e2e: CSS Modules export class names like Gatsby (dashes camelCased)", () => {
  let dir: string
  let html: string

  beforeAll(() => {
    dir = createSite("css-modules", { files })
    execFile(process.execPath, [bin, "build"], {
      cwd: dir,
      env: { ...process.env, GOATLY_SILENT: "1" },
    })
    html = fs.readFileSync(path.join(dir, "public/index.html"), "utf8")
  })
  afterAll(() => removeSite(dir))

  it("exports dashed names camelCased, and only so", () => {
    // (underscores stay, as css-loader's "dashesOnly" leaves them)
    const names = "copySuccess copyWrapper plain snake_case"
    expect(html).toContain(`data-named="${names}" data-all="${names}"`)
  })

  it("gives the imported name the class of the rule", () => {
    const className = html.match(/id="wrapper" class="([^"]+)"/)?.[1]
    expect(className).toMatch(/copy-wrapper/)
    const assets = path.join(dir, "public/assets")
    const css = fs.readdirSync(assets).filter((f) => f.endsWith(".css"))
    const sheet = css.map((f) => fs.readFileSync(path.join(assets, f), "utf8")).join("\n")
    expect(sheet).toContain(`.${className}{color:red}`)
  })
})
