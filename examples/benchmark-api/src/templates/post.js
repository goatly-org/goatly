import React from "react"
import { Link, graphql } from "gatsby"
import Layout from "../components/layout"

export default function Post({ data }) {
  const post = data.post
  return (
    <Layout>
      <article>
        <h1>{post.title}</h1>
        <p>
          {post.date} · {post.readingTime} min read
        </p>
        {post.author && <Byline author={post.author} categories={post.categories} />}
        <div dangerouslySetInnerHTML={{ __html: post.body }} />
        {post.images?.length > 0 && (
          <section>
            {post.images.map((image) => (
              <figure key={image.url}>
                <img
                  src={image.url}
                  alt={image.alt}
                  width={image.width}
                  height={image.height}
                  loading="lazy"
                />
                <figcaption>{image.alt}</figcaption>
              </figure>
            ))}
          </section>
        )}
        <p>
          {post.tags.map((t) => (
            <Link key={t} to={`/tags/${t}/`} style={{ marginRight: 8 }}>
              #{t}
            </Link>
          ))}
        </p>
      </article>
      {post.related?.length > 0 && (
        <aside>
          <h2>Related posts</h2>
          <ul>
            {post.related.map((related) => (
              <li key={related.slug}>
                <Link to={`/posts/${related.slug}/`}>{related.title}</Link> ({related.date}
                {related.author && `, ${related.author.name}`})<p>{related.excerpt}</p>
              </li>
            ))}
          </ul>
        </aside>
      )}
    </Layout>
  )
}

// (the author, categories, images and related posts are only there with the large profile)
function Byline({ author, categories }) {
  return (
    <p>
      <img src={author.avatar.url} alt="" width={48} height={48} />{" "}
      <Link to={`/authors/${author.slug}/`}>{author.name}</Link>
      {categories?.map((category) => (
        <React.Fragment key={category.slug}>
          {" · "}
          <Link to={`/categories/${category.slug}/`}>{category.name}</Link>
        </React.Fragment>
      ))}
    </p>
  )
}

export const Head = ({ data }) => (
  <>
    <title>{data.post.seo?.title ?? data.post.title}</title>
    <meta name="description" content={data.post.seo?.description ?? data.post.description} />
    {data.post.seo && <link rel="canonical" href={data.post.seo.canonical} />}
    {data.post.seo?.noindex && <meta name="robots" content="noindex" />}
  </>
)

export const query = graphql`
  query BenchPost($id: String!) {
    post(id: { eq: $id }) {
      body
      readingTime
      title
      description
      date(formatString: "MMMM DD, YYYY")
      tags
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
      images {
        url
        alt
        width
        height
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
        date(formatString: "MMMM DD, YYYY")
        author {
          name
        }
      }
    }
  }
`
