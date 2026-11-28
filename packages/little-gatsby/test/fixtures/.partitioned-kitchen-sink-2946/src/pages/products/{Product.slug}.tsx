import { useEffect, useState } from "react"
import { graphql, Link, type PageProps } from "gatsby"

export default function ProductPage({
  data,
  params,
}: PageProps<{ product: { name: string; priceLabel: string } }>) {
  // e2e: the template mounts anew for each product page (no state of the previous one)
  const [firstName] = useState(data.product.name)
  useEffect(() => {
    const w = window as any
    w.__ksProductMounts = (w.__ksProductMounts ?? []).concat(data.product.name)
  }, [])
  const other = params.slug === "product-1" ? "product-2" : "product-1"
  return (
    <article>
      <h1>{data.product.name}</h1>
      <p data-testid="price">{data.product.priceLabel}</p>
      <p data-testid="param">{params.slug}</p>
      <p id="first-name">{firstName}</p>
      <Link to={`/products/${other}`} id="to-other-product">
        Other product
      </Link>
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
