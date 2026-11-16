import { graphql, type PageProps } from "gatsby"

export default function ProductPage({
  data,
  params,
}: PageProps<{ product: { name: string; priceLabel: string } }>) {
  return (
    <article>
      <h1>{data.product.name}</h1>
      <p data-testid="price">{data.product.priceLabel}</p>
      <p data-testid="param">{params.slug}</p>
    </article>
  )
}

export const query = graphql`
  query ProductPage($id: String!) {
    product(id: { eq: $id }) {
      name
      ...ProductPrice
    }
  }
`
