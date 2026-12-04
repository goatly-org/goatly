import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"
import { price } from "../components/blocks"

// the products of the brand: a filter on the node a reference resolves to
export default function Brand({ data }) {
  return (
    <Layout>
      <img src={data.cmsBrand.logo.url} alt="" width={96} />
      <h1>{data.cmsBrand.name}</h1>
      <p>{data.cmsBrand.description}</p>
      <ul>
        {data.allCmsProduct.nodes.map((product) => (
          <li key={product.slug}>
            <Link to={`/products/${product.slug}/`}>{product.name}</Link> {price(product.price)}
          </li>
        ))}
      </ul>
    </Layout>
  )
}

export const Head = ({ data }) => <title>{data.cmsBrand.name}</title>

export const query = graphql`
  query BenchBrand($id: String!, $slug: String!) {
    cmsBrand(id: { eq: $id }) {
      name
      description
      logo {
        url
      }
    }
    allCmsProduct(filter: { brand: { slug: { eq: $slug } } }, sort: { name: ASC }, limit: 100) {
      nodes {
        slug
        name
        price {
          amount
          currency
        }
      }
    }
  }
`
