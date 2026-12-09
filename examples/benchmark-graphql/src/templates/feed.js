import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

// (large profile) a category's feed: its newest 100 articles with their full text
export default function Feed({ data }) {
  return (
    <Layout>
      <h1>{data.cmsCategory.name}: latest</h1>
      <p>{data.cmsCategory.description}</p>
      {data.allCmsArticle.nodes.map((article) => (
        <article key={article.slug}>
          <h2>
            <Link to={`/articles/${article.slug}/`}>{article.title}</Link>
          </h2>
          <p>
            {article.author.name} · {article.publishedAt}
          </p>
          <img src={article.hero.url} alt={article.hero.alt} width={720} />
          <div dangerouslySetInnerHTML={{ __html: article.body }} />
        </article>
      ))}
    </Layout>
  )
}

export const Head = ({ data }) => <title>{`${data.cmsCategory.name}: latest`}</title>

export const query = graphql`
  query BenchFeed($id: String!, $slug: String!) {
    cmsCategory(id: { eq: $id }) {
      name
      description
    }
    allCmsArticle(
      filter: { categories: { elemMatch: { slug: { eq: $slug } } } }
      sort: { publishedAt: DESC }
      limit: 100
    ) {
      nodes {
        slug
        title
        publishedAt(formatString: "MMMM DD, YYYY")
        body
        author {
          name
        }
        hero {
          url
          alt
        }
      }
    }
  }
`
