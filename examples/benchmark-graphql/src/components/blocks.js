import React from "react"
import { Link } from "gatsby"

const price = ({ amount, currency }) => `${(amount / 100).toFixed(2)} ${currency}`

/** the blocks of an article or a landing page: a union, rendered by its type */
export default function Blocks({ blocks }) {
  return blocks.map((block, i) => {
    switch (block.__typename) {
      case "Cms_RichTextBlock":
        return <div key={i} dangerouslySetInnerHTML={{ __html: block.html }} />
      case "Cms_QuoteBlock":
        return (
          <blockquote key={i}>
            <p>{block.text}</p>
            <cite>{block.attribution}</cite>
          </blockquote>
        )
      case "Cms_GalleryBlock":
        return (
          <section key={i}>
            {block.images.map((image) => (
              <img key={image.url} src={image.url} alt={image.alt} width={320} loading="lazy" />
            ))}
          </section>
        )
      case "Cms_CalloutBlock":
        return (
          <aside key={i}>
            <h3>{block.title}</h3>
            <p>{block.body}</p>
            <Link to={block.link}>Read more</Link>
          </aside>
        )
      case "Cms_HeroBlock":
        return (
          <header key={i}>
            <img src={block.image.url} alt={block.image.alt} width={720} />
            <h2>{block.heading}</h2>
            <p>{block.text}</p>
          </header>
        )
      case "Cms_ProductGridBlock":
        return (
          <section key={i}>
            <h2>{block.title}</h2>
            <ul>
              {block.products.map((product) => (
                <li key={product.slug}>
                  <Link to={`/products/${product.slug}/`}>{product.name}</Link>{" "}
                  {price(product.price)}
                </li>
              ))}
            </ul>
          </section>
        )
      case "Cms_ArticleListBlock":
        return (
          <section key={i}>
            <h2>{block.title}</h2>
            <ul>
              {block.articles.map((article) => (
                <li key={article.slug}>
                  <Link to={`/articles/${article.slug}/`}>{article.title}</Link>
                  <p>{article.excerpt}</p>
                </li>
              ))}
            </ul>
          </section>
        )
      default:
        return null
    }
  })
}

export { price }
