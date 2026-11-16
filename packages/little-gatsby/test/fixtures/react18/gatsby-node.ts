import path from "node:path"
import type { GatsbyNode } from "gatsby"

export const createPages: GatsbyNode["createPages"] = ({ actions }) => {
  actions.createSlice({
    id: "header",
    component: path.resolve("src/components/header-slice.tsx"),
    context: { greeting: "Hi from slice" },
  })
}
