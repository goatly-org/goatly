import type { GatsbyNode } from "gatsby"

interface Options {
  count: number
  label: string
}

export const pluginOptionsSchema: GatsbyNode["pluginOptionsSchema"] = ({ Joi }) =>
  Joi.object({ count: Joi.number().default(1), label: Joi.string().default("Product") })

export const sourceNodes: GatsbyNode["sourceNodes"] = (
  { actions, createNodeId, createContentDigest },
  options,
) => {
  const { count, label } = options as unknown as Options
  for (let i = 1; i <= count; i++) {
    const data = { name: `${label} ${i}`, slug: `product-${i}`, price: i * 10 }
    actions.createNode({
      ...data,
      id: createNodeId(`product-${i}`),
      parent: null,
      children: [],
      internal: { type: "Product", contentDigest: createContentDigest(data) },
    })
  }
}

export const createSchemaCustomization: GatsbyNode["createSchemaCustomization"] = ({
  actions,
  schema,
}) => {
  actions.createTypes([
    schema.buildObjectType({
      name: "Product",
      interfaces: ["Node"],
      fields: {
        name: "String!",
        slug: "String!",
        price: "Int",
        priceLabel: { type: "String", resolve: (source: any) => `$${source.price}` },
      },
    }),
  ])
}
