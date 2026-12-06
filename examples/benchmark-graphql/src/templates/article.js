import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"
import Blocks from "../components/blocks"

export default function Article({ data }) {
  const article = data.cmsArticle
  return (
    <Layout>
      <article>
        <img src={article.hero.url} alt={article.hero.alt} width={720} />
        <h1>{article.title}</h1>
        <p>
          <img src={article.author.avatar.url} alt="" width={48} height={48} />{" "}
          <Link to={`/authors/${article.author.slug}/`}>{article.author.name}</Link>
          {" · "}
          {article.publishedAt} · {article.readingTime} min read
          {article.categories.map((category) => (
            <React.Fragment key={category.slug}>
              {" · "}
              <Link to={`/categories/${category.slug}/`}>{category.name}</Link>
            </React.Fragment>
          ))}
        </p>
        <div dangerouslySetInnerHTML={{ __html: article.body }} />
        <Blocks blocks={article.blocks} />
        <p>
          {article.tags.map((tag) => (
            <Link key={tag.slug} to={`/tags/${tag.slug}/`} style={{ marginRight: 8 }}>
              #{tag.name}
            </Link>
          ))}
        </p>
      </article>
      <aside>
        <h2>Related articles</h2>
        <ul>
          {article.related.map((related) => (
            <li key={related.slug}>
              <Link to={`/articles/${related.slug}/`}>{related.title}</Link> ({related.publishedAt},{" "}
              {related.author.name})<p>{related.excerpt}</p>
            </li>
          ))}
        </ul>
      </aside>
      {data.more && (
        <aside>
          <h2>More on these topics</h2>
          <ul>
            {data.more.nodes.map((article) => (
              <li key={article.slug}>
                <Link to={`/articles/${article.slug}/`}>{article.title}</Link> (
                {article.publishedAt})<p>{article.excerpt}</p>
              </li>
            ))}
          </ul>
        </aside>
      )}
    </Layout>
  )
}

export const Head = ({ data }) => (
  <>
    <title>{data.cmsArticle.seo.title}</title>
    <meta name="description" content={data.cmsArticle.seo.description} />
    <link rel="canonical" href={data.cmsArticle.seo.canonical} />
    {data.cmsArticle.seo.noindex && <meta name="robots" content="noindex" />}
  </>
)

export const query = graphql`
  query BenchArticle($id: String!, $large: Boolean = false, $tags: [String] = []) {
    # (the large profile: the newest articles that share a tag with this one)
    more: allCmsArticle(
      filter: { tags: { elemMatch: { slug: { in: $tags } } }, id: { ne: $id } }
      sort: { publishedAt: DESC }
      limit: 6
    ) @include(if: $large) {
      nodes {
        slug
        title
        excerpt
        publishedAt(formatString: "MMMM DD, YYYY")
      }
    }
    cmsArticle(id: { eq: $id }) {
      title
      body
      readingTime
      publishedAt(formatString: "MMMM DD, YYYY")
      author {
        name
        slug
        avatar {
          url
        }
      }
      categories {
        name
        slug
      }
      tags {
        name
        slug
      }
      hero {
        url
        alt
      }
      blocks {
        __typename
        ... on Cms_RichTextBlock {
          html
        }
        ... on Cms_QuoteBlock {
          text
          attribution
        }
        ... on Cms_GalleryBlock {
          images {
            url
            alt
          }
        }
        ... on Cms_CalloutBlock {
          title
          body
          link
        }
      }
      seo {
        title
        description
        canonical
        noindex
      }
      related {
        slug
        title
        excerpt
        publishedAt(formatString: "MMMM DD, YYYY")
        author {
          name
        }
      }
    }
  }
`
