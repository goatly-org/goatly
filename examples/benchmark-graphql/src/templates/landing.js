import React from "react"
import { graphql } from "gatsby"
import Layout from "../components/layout"
import Blocks from "../components/blocks"

export default function Landing({ data }) {
  return (
    <Layout>
      <h1>{data.cmsLanding.title}</h1>
      <Blocks blocks={data.cmsLanding.blocks} />
    </Layout>
  )
}

export const Head = ({ data }) => <title>{data.cmsLanding.title}</title>

export const query = graphql`
  query BenchLanding($id: String!) {
    cmsLanding(id: { eq: $id }) {
      title
      blocks {
        __typename
        ... on Cms_HeroBlock {
          heading
          text
          image {
            url
            alt
          }
        }
        ... on Cms_RichTextBlock {
          html
        }
        ... on Cms_QuoteBlock {
          text
          attribution
        }
        ... on Cms_ProductGridBlock {
          title
          products {
            slug
            name
            price {
              amount
              currency
            }
          }
        }
        ... on Cms_ArticleListBlock {
          title
          articles {
            slug
            title
            excerpt
          }
        }
      }
    }
  }
`
