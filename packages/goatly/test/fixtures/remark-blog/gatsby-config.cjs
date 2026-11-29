// gatsby-starter-blog's gatsby-config (Gatsby 5), CommonJS like the starter, with the remark
// plugins, analytics and catch-links that the blogs built from it add (bchiang7/v4,
// taniarascia.com, leonids, hero-blog). gatsby-plugin-offline is left out: goatly doesn't support it.
// test/remark-blog.e2e.test.ts builds it.
module.exports = {
  siteMetadata: {
    title: `Remark Blog`,
    author: { name: `Kyle Mathews`, summary: `who lives and works in San Francisco.` },
    description: `A starter blog demonstrating what Gatsby can do.`,
    siteUrl: `https://example.com`,
    social: { twitter: `kylemathews` },
  },
  plugins: [
    `gatsby-plugin-image`,
    {
      resolve: `gatsby-source-filesystem`,
      options: { path: `${__dirname}/content/blog`, name: `blog` },
    },
    {
      resolve: `gatsby-source-filesystem`,
      options: { name: `images`, path: `${__dirname}/src/images` },
    },
    {
      resolve: `gatsby-transformer-remark`,
      options: {
        plugins: [
          { resolve: `gatsby-remark-images`, options: { maxWidth: 630 } },
          {
            resolve: `gatsby-remark-responsive-iframe`,
            options: { wrapperStyle: `margin-bottom: 1.0725rem` },
          },
          `gatsby-remark-autolink-headers`,
          `gatsby-remark-prismjs`,
          `gatsby-remark-copy-linked-files`,
          `gatsby-remark-smartypants`,
        ],
      },
    },
    `gatsby-transformer-sharp`,
    `gatsby-plugin-sharp`,
    {
      resolve: `gatsby-plugin-google-gtag`,
      options: { trackingIds: [`G-FIXTURE123`], pluginConfig: { head: true } },
    },
    `gatsby-plugin-catch-links`,
    {
      resolve: `gatsby-plugin-feed`,
      options: {
        query: `
          {
            site {
              siteMetadata {
                title
                description
                siteUrl
                site_url: siteUrl
              }
            }
          }
        `,
        feeds: [
          {
            serialize: ({ query: { site, allMarkdownRemark } }) => {
              return allMarkdownRemark.nodes.map((node) => {
                return Object.assign({}, node.frontmatter, {
                  description: node.excerpt,
                  date: node.frontmatter.date,
                  url: site.siteMetadata.siteUrl + node.fields.slug,
                  guid: site.siteMetadata.siteUrl + node.fields.slug,
                  custom_elements: [{ "content:encoded": node.html }],
                })
              })
            },
            query: `{
              allMarkdownRemark(sort: {frontmatter: {date: DESC}}) {
                nodes {
                  excerpt
                  html
                  fields {
                    slug
                  }
                  frontmatter {
                    title
                    date
                  }
                }
              }
            }`,
            output: "/rss.xml",
            title: "Remark Blog RSS Feed",
          },
        ],
      },
    },
  ],
}
