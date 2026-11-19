import path from "node:path"
import type { GatsbyNode } from "gatsby"

enum Paths {
  Demo = "/ts-plugin/",
}

interface Options {
  label: string
}

export const pluginOptionsSchema: GatsbyNode["pluginOptionsSchema"] = ({ Joi }) =>
  Joi.object({ label: Joi.string().required() })

export const createPages: GatsbyNode["createPages"] = ({ actions }, options) => {
  const { label } = options as unknown as Options
  actions.createPage({
    path: Paths.Demo,
    component: path.join(import.meta.dirname, "templates", "demo.tsx"),
    context: { label },
  })
}
