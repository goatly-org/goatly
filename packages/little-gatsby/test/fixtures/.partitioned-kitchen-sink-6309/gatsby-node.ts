import type { GatsbyNode } from "gatsby"

export const createPages: GatsbyNode["createPages"] = async ({ actions }) => {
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
