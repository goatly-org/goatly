import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"
import { price } from "../components/blocks"

export default function Product({ data }) {
  const product = data.cmsProduct
  return (
    <Layout>
      <article>
        <h1>{product.name}</h1>
        <p>
          <Link to={`/brands/${product.brand.slug}/`}>{product.brand.name}</Link>
          {" · "}
          <Link to={`/categories/${product.category.slug}/`}>{product.category.name}</Link>
          {" · "}
          {product.sku}
        </p>
        <p>
          <strong>{price(product.price)}</strong>
        </p>
        {product.images.map((image) => (
          <img key={image.url} src={image.url} alt={image.alt} width={image.width / 4} />
        ))}
        <div dangerouslySetInnerHTML={{ __html: product.description }} />
        <table>
          <tbody>
            {product.specs.map((spec) => (
              <tr key={spec.name}>
                <th>{spec.name}</th>
                <td>{spec.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <ul>
          {product.variants.map((variant) => (
            <li key={variant.sku}>
              {variant.name}: {price(variant.price)} ({variant.stock} in stock)
            </li>
          ))}
        </ul>
      </article>
      <section>
        <h2>Reviews</h2>
        {product.reviews.map((review) => (
          <blockquote key={review.title}>
            <h3>
              {review.title} ({review.rating}/5)
            </h3>
            <p>{review.body}</p>
            <cite>
              {review.reviewer}, {review.createdAt}
            </cite>
          </blockquote>
        ))}
      </section>
      <aside>
        <h2>Related products</h2>
        <ul>
          {product.related.map((related) => (
            <li key={related.slug}>
              <Link to={`/products/${related.slug}/`}>{related.name}</Link> {price(related.price)}
            </li>
          ))}
        </ul>
      </aside>
    </Layout>
  )
}

export const Head = ({ data }) => <title>{data.cmsProduct.name}</title>

export const query = graphql`
  query BenchProduct($id: String!) {
    cmsProduct(id: { eq: $id }) {
      name
      sku
      description
      price {
        amount
        currency
      }
      specs {
        name
        value
      }
      variants {
        sku
        name
        stock
        price {
          amount
          currency
        }
      }
      images {
        url
        alt
        width
      }
      category {
        name
        slug
      }
      brand {
        name
        slug
      }
      reviews {
        rating
        title
        body
        reviewer
        createdAt(formatString: "MMMM DD, YYYY")
      }
      related {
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
