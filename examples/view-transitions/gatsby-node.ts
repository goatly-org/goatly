import path from "node:path"
import type { GatsbyNode } from "gatsby"
import { goats } from "./src/goats"

export const createPages: GatsbyNode["createPages"] = ({ actions }) => {
  goats.forEach((goat, index) => {
    actions.createPage({
      path: `/goats/${goat.slug}/`,
      component: path.resolve("src/templates/goat.tsx"),
      context: {
        slug: goat.slug,
        previous: goats[index - 1]?.slug ?? null,
        next: goats[index + 1]?.slug ?? null,
      },
    })
  })
}
