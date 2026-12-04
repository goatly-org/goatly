import { defineCollection } from "astro:content"
import { goatlyLoader } from "@goatly/astro/loader"

type Post = { id: string; html: string; frontmatter: { title: string }; fields: { slug: string } }

// the Markdown nodes of gatsby-transformer-remark as an Astro content collection
const posts = defineCollection({
  loader: goatlyLoader<Post>({
    query: `{
      allMarkdownRemark(sort: { frontmatter: { date: ASC } }) {
        nodes { id html frontmatter { title } fields { slug } }
      }
    }`,
    id: (post) => post.fields.slug,
    html: "html",
  }),
})

export const collections = { posts }
