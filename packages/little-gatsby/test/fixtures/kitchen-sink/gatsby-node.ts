import path from "node:path"
import type { GatsbyNode } from "gatsby"

export const createPages: GatsbyNode["createPages"] = async ({ actions }) => {
  actions.createSlice({
    id: "header",
    component: path.resolve("src/components/header-slice.tsx"),
    context: { greeting: "Hello from a slice" },
  })
  actions.createRedirect({
    fromPath: "/old",
    toPath: "/about",
    redirectInBrowser: true,
    isPermanent: true,
  })
}

export const onCreateDevServer: GatsbyNode["onCreateDevServer"] = ({ app }) => {
  ;(app as any).get("/api/hello/:name", (req: any, res: any) =>
    res.json({ hello: req.params.name }),
  )
}
