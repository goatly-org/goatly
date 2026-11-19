import fs from "node:fs"
import path from "node:path"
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
  // (incremental build tests change the price of product 2)
  const bump = Number(process.env.KS_PRODUCT_2_PRICE_BUMP ?? 0)
  for (let i = 1; i <= count; i++) {
    const data = {
      name: `${label} ${i}`,
      slug: `product-${i}`,
      price: i * 10 + (i === 2 ? bump : 0),
    }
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

// like gatsby-transformer-sharp: provides fragments by writing them to .cache/fragments
export const onPreExtractQueries: GatsbyNode["onPreExtractQueries"] = ({ store }) => {
  const dir = path.join(store.getState().program.directory, ".cache", "fragments")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, "product-fragments.js"),
    'import { graphql } from "gatsby"\n' +
      "export const productPrice = graphql`fragment ProductPrice on Product { priceLabel }`\n",
  )
}
