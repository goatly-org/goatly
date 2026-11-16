import { Link, graphql, type PageProps } from "gatsby"
import Header from "../components/header"

type Data = {
  allProduct: { nodes: Array<{ name: string; gatsbyPath: string; priceLabel: string }> }
}

export default function Index({ data }: PageProps<Data>) {
  return (
    <main>
      <Header greeting="Hello from a header" title="(index)" />
      <h1>Products</h1>
      <ul>
        {data.allProduct.nodes.map((p) => (
          <li key={p.name}>
            <Link to={p.gatsbyPath}>{p.name}</Link> {p.priceLabel}
          </li>
        ))}
      </ul>
      <Link to="/about">About</Link>
    </main>
  )
}

export const query = graphql`
  {
    allProduct(sort: { price: DESC }) {
      nodes {
        name
        priceLabel
        gatsbyPath(filePath: "/products/{Product.slug}")
      }
    }
  }
`
