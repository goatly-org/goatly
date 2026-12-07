import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

// (large profile) the index of a local search: every article and product, in one page's data –
// the page itself shows the newest entries, a search script would read the rest
export default function Search({ data }) {
  const { articles, products } = data
  return (
    <Layout>
      <h1>Search</h1>
      <p>
        {articles.totalCount} articles, {products.totalCount} products
      </p>
      <ul>
        {articles.nodes.slice(0, 50).map((article) => (
          <li key={article.slug}>
            <Link to={`/articles/${article.slug}/`}>{article.title}</Link> ({article.publishedAt},{" "}
            {article.author.name}) {article.tags.map((tag) => `#${tag.name}`).join(" ")}
          </li>
        ))}
      </ul>
      <ul>
        {products.nodes.slice(0, 50).map((product) => (
          <li key={product.slug}>
            <Link to={`/products/${product.slug}/`}>{product.name}</Link> ({product.sku},{" "}
            {product.brand.name}, {(product.price.amount / 100).toFixed(2)} {product.price.currency}
            )
          </li>
        ))}
      </ul>
    </Layout>
  )
}

export const Head = () => <title>Search</title>

export const query = graphql`
  query BenchSearch {
    articles: allCmsArticle(sort: { publishedAt: DESC }) {
      totalCount
      nodes {
        slug
        title
        excerpt
        publishedAt(formatString: "YYYY-MM-DD")
        author {
          name
        }
        tags {
          name
        }
      }
    }
    products: allCmsProduct(sort: { name: ASC }) {
      totalCount
      nodes {
        slug
        name
        sku
        price {
          amount
          currency
        }
        brand {
          name
        }
      }
    }
  }
`
