// The content of the benchmark GraphQL API (server.mjs): a CMS with articles, products, reviews,
// landing pages built from blocks, and the authors, categories, tags, brands and assets they
// reference. Every entry is computed from its type and index – the same PAGES gives the same
// content – so nothing is kept in memory or on disk.
//
// PAGES is about the number of pages the site builds from it (default 1,000): 60% articles, 30%
// products, 5% landing pages, the rest lists (authors, categories, tags, brands, paginated lists).
//
// PROFILE=large makes the entries as big as those of a content-heavy site: long-form articles
// (about 40 KB instead of 10 KB) with more tags, related articles and galleries, products
// with 40 specs, up to 12 variants and long descriptions, and longer reviews. The site builds more
// kinds of pages from them (see gatsby-node.mjs).
import { textGenerator } from "../../benchmark/posts.mjs"

export const large = process.env.PROFILE === "large"

export function counts(pages = Number(process.env.PAGES ?? 1000)) {
  const articles = Math.max(20, Math.round(pages * 0.6))
  const products = Math.max(10, Math.round(pages * 0.3))
  return {
    Article: articles,
    Product: products,
    Landing: Math.max(2, Math.round(pages * 0.05)),
    Review: products * 2,
    Author: Math.max(5, Math.round(articles / 200)),
    Category: Math.min(60, Math.max(4, Math.round(pages / 500))),
    Tag: Math.min(300, Math.max(10, Math.round(pages / 300))),
    Brand: Math.min(200, Math.max(5, Math.round(products / 150))),
    // one hero image per article, two images per product, an avatar per author, a logo per brand
    Asset: articles + 2 * products + Math.max(5, Math.round(articles / 200)) + 200,
  }
}

const ref = (type, id) => ({ __typename: type, id: `${type}:${id}` })
const seedOf = (type, i) =>
  ((i + 1) * 2654435761 + type.length * 97 + type.charCodeAt(0)) % 4294967296
/** the entries of the API, by type: (index, counts) → entry (references are { __typename, id }) */
export const generators = {
  Asset(i) {
    const { sentence } = textGenerator(seedOf("Asset", i))
    return {
      ...ref("Asset", i),
      url: `https://images.example.com/assets/${i}.jpg`,
      alt: sentence(6).slice(0, -1),
      width: 1600 - (i % 4) * 200,
      height: 900 - (i % 3) * 100,
      mimeType: "image/jpeg",
    }
  },
  Author(i, n) {
    const { sentence, paragraph } = textGenerator(seedOf("Author", i))
    const name = `Author ${i} ${sentence(2).slice(0, -1)}`
    return {
      ...ref("Author", i),
      slug: `author-${i}`,
      name,
      bio: paragraph(),
      // (the last assets are the avatars and logos)
      avatar: ref("Asset", n.Article + 2 * n.Product + i),
    }
  },
  Category(i) {
    const { sentence } = textGenerator(seedOf("Category", i))
    return {
      ...ref("Category", i),
      slug: `category-${i}`,
      name: `Category ${i}`,
      description: sentence(14),
    }
  },
  Tag(i) {
    return { ...ref("Tag", i), slug: `tag-${i}`, name: `Tag ${i}` }
  },
  Brand(i, n) {
    const { sentence } = textGenerator(seedOf("Brand", i))
    return {
      ...ref("Brand", i),
      slug: `brand-${i}`,
      name: `Brand ${i}`,
      description: sentence(16),
      logo: ref("Asset", n.Article + 2 * n.Product + n.Author + (i % 200)),
    }
  },
  Review(i) {
    const { rand, sentence, paragraph } = textGenerator(seedOf("Review", i))
    return {
      ...ref("Review", i),
      rating: 1 + Math.floor(rand() * 5),
      title: sentence(5).slice(0, -1),
      body: large ? [paragraph(), paragraph(), paragraph()].join("\n\n") : paragraph(),
      reviewer: `Reviewer ${Math.floor(rand() * 5000)}`,
      createdAt: new Date(Date.UTC(2020, 0, 1) + i * 3600_000 * 3).toISOString(),
      // (the product that lists it, see Product.reviews)
      product: ref("Product", Math.floor(i / 2)),
    }
  },
  Article(i, n) {
    const { rand, sentence, paragraph } = textGenerator(seedOf("Article", i))
    const title = `Article ${i}: ${sentence(5).slice(0, -1)}`
    const sections = large ? 28 + (i % 12) : 4 + (i % 4)
    const html = []
    for (let s = 0; s < sections; s++) {
      html.push(`<h2>${sentence(4)}</h2>`, `<p>${paragraph()}</p>`, `<p>${paragraph()}</p>`)
      if (s % 2 === 0)
        html.push(`<ul>${Array.from({ length: 4 }, () => `<li>${sentence(7)}</li>`).join("")}</ul>`)
    }
    // (like editors write: typographic quotes and dashes – text that is not Latin-1)
    html.push(`<p>“${sentence(9)}” – ${sentence(3)}…</p>`)
    const blocks = [{ __typename: "RichTextBlock", html: `<p>${paragraph()}</p>` }]
    if (i % 3 === 0)
      blocks.push({ __typename: "QuoteBlock", text: sentence(14), attribution: sentence(2) })
    if (large || i % 5 === 0)
      blocks.push({
        __typename: "GalleryBlock",
        images: (large ? [1, 2, 3, 4, 5, 6, 7, 8] : [1, 2, 3]).map((k) =>
          ref("Asset", (i + k * 31) % n.Article),
        ),
      })
    if (i % 4 === 0)
      blocks.push({
        __typename: "CalloutBlock",
        title: sentence(4),
        body: sentence(18),
        link: `/articles/article-${(i + 1) % n.Article}/`,
      })
    const related = new Set()
    for (const offset of large ? [1, 2, 5, 97, 211, 389, 997, 1999] : [1, 2, 97, 389]) {
      const id = (i + offset) % n.Article
      if (id !== i) related.add(id)
    }
    return {
      ...ref("Article", i),
      slug: `article-${i}`,
      title,
      publishedAt: new Date(Date.UTC(2015, 0, 1) + i * 3600_000 * 5).toISOString(),
      updatedAt: new Date(Date.UTC(2021, 0, 1) + i * 60_000).toISOString(),
      excerpt: sentence(24),
      readingTime: 2 + sections,
      body: html.join("\n"),
      author: ref("Author", (i * 13) % n.Author),
      categories: [...new Set([i % n.Category, (i * 7 + 3) % n.Category])].map((id) =>
        ref("Category", id),
      ),
      tags: [
        ...new Set(
          [i, i * 11 + 5, i * 17 + 1, ...(large ? [i * 23 + 7, i * 29 + 2, i * 31 + 9] : [])].map(
            (k) => k % n.Tag,
          ),
        ),
      ].map((id) => ref("Tag", id)),
      hero: ref("Asset", i),
      related: [...related].map((id) => ref("Article", id)),
      blocks,
      seo: {
        title: `${title} | Benchmark`,
        description: sentence(16),
        canonical: `https://example.com/articles/article-${i}/`,
        noindex: i % 50 === 0,
      },
      featured: rand() < 0.02,
    }
  },
  Product(i, n) {
    const { rand, sentence, paragraph } = textGenerator(seedOf("Product", i))
    const name = `Product ${i} ${sentence(3).slice(0, -1)}`
    const amount = 500 + Math.floor(rand() * 50000)
    const related = new Set()
    for (const offset of [1, 3, 53, 211]) {
      const id = (i + offset) % n.Product
      if (id !== i) related.add(id)
    }
    return {
      ...ref("Product", i),
      slug: `product-${i}`,
      name,
      sku: `SKU-${String(i).padStart(7, "0")}`,
      description: Array.from({ length: large ? 8 : 2 }, () => `<p>${paragraph()}</p>`).join(""),
      price: { amount, currency: "EUR" },
      specs: Array.from({ length: large ? 40 : 10 }, (_, k) => ({
        name: `Spec ${k}`,
        value: sentence(3).slice(0, -1),
      })),
      variants: Array.from({ length: large ? 4 + (i % 9) : 1 + (i % 4) }, (_, k) => ({
        sku: `SKU-${String(i).padStart(7, "0")}-${k}`,
        name: sentence(2).slice(0, -1),
        price: { amount: amount + k * 100, currency: "EUR" },
        stock: Math.floor(rand() * 200),
      })),
      images: [ref("Asset", n.Article + 2 * i), ref("Asset", n.Article + 2 * i + 1)],
      category: ref("Category", i % n.Category),
      brand: ref("Brand", (i * 31) % n.Brand),
      // (one or two reviews: 2i, and 2i + 1 for every other product)
      reviews: [ref("Review", 2 * i), ref("Review", 2 * i + 1)].slice(0, 1 + (i % 2)),
      related: [...related].map((id) => ref("Product", id)),
    }
  },
  Landing(i, n) {
    const { sentence, paragraph } = textGenerator(seedOf("Landing", i))
    return {
      ...ref("Landing", i),
      slug: `landing-${i}`,
      title: `Landing ${i}: ${sentence(4).slice(0, -1)}`,
      blocks: [
        {
          __typename: "HeroBlock",
          heading: sentence(5),
          text: sentence(20),
          image: ref("Asset", (i * 37) % n.Article),
        },
        { __typename: "RichTextBlock", html: `<p>${paragraph()}</p><p>${paragraph()}</p>` },
        {
          __typename: "ProductGridBlock",
          title: sentence(3),
          products: Array.from({ length: 8 }, (_, k) =>
            ref("Product", (i * 41 + k * 7) % n.Product),
          ),
        },
        {
          __typename: "ArticleListBlock",
          title: sentence(3),
          articles: Array.from({ length: 6 }, (_, k) =>
            ref("Article", (i * 43 + k * 11) % n.Article),
          ),
        },
        { __typename: "QuoteBlock", text: sentence(14), attribution: sentence(2) },
      ],
    }
  },
}

/** the API's schema: every node type has a list field with limit/offset, like a headless CMS */
export const typeDefs = /* GraphQL */ `
  type Query {
    counts: [Count!]!
    assets(limit: Int!, offset: Int!): [Asset!]!
    authors(limit: Int!, offset: Int!): [Author!]!
    categories(limit: Int!, offset: Int!): [Category!]!
    tags(limit: Int!, offset: Int!): [Tag!]!
    brands(limit: Int!, offset: Int!): [Brand!]!
    reviews(limit: Int!, offset: Int!): [Review!]!
    articles(limit: Int!, offset: Int!): [Article!]!
    products(limit: Int!, offset: Int!): [Product!]!
    landings(limit: Int!, offset: Int!): [Landing!]!
  }
  type Count {
    type: String!
    count: Int!
  }
  type Asset {
    id: ID!
    url: String!
    alt: String!
    width: Int!
    height: Int!
    mimeType: String!
  }
  type Author {
    id: ID!
    slug: String!
    name: String!
    bio: String!
    avatar: Asset!
  }
  type Category {
    id: ID!
    slug: String!
    name: String!
    description: String!
  }
  type Tag {
    id: ID!
    slug: String!
    name: String!
  }
  type Brand {
    id: ID!
    slug: String!
    name: String!
    description: String!
    logo: Asset!
  }
  type Review {
    id: ID!
    rating: Int!
    title: String!
    body: String!
    reviewer: String!
    createdAt: String!
    product: Product!
  }
  type Seo {
    title: String!
    description: String!
    canonical: String!
    noindex: Boolean!
  }
  type Article {
    id: ID!
    slug: String!
    title: String!
    publishedAt: String!
    updatedAt: String!
    excerpt: String!
    readingTime: Int!
    body: String!
    author: Author!
    categories: [Category!]!
    tags: [Tag!]!
    hero: Asset!
    related: [Article!]!
    blocks: [Block!]!
    seo: Seo!
    featured: Boolean!
  }
  type Money {
    amount: Int!
    currency: String!
  }
  type Spec {
    name: String!
    value: String!
  }
  type Variant {
    sku: String!
    name: String!
    price: Money!
    stock: Int!
  }
  type Product {
    id: ID!
    slug: String!
    name: String!
    sku: String!
    description: String!
    price: Money!
    specs: [Spec!]!
    variants: [Variant!]!
    images: [Asset!]!
    category: Category!
    brand: Brand!
    reviews: [Review!]!
    related: [Product!]!
  }
  type Landing {
    id: ID!
    slug: String!
    title: String!
    blocks: [Block!]!
  }
  union Block =
    | RichTextBlock
    | QuoteBlock
    | GalleryBlock
    | CalloutBlock
    | HeroBlock
    | ProductGridBlock
    | ArticleListBlock
  type RichTextBlock {
    html: String!
  }
  type QuoteBlock {
    text: String!
    attribution: String!
  }
  type GalleryBlock {
    images: [Asset!]!
  }
  type CalloutBlock {
    title: String!
    body: String!
    link: String!
  }
  type HeroBlock {
    heading: String!
    text: String!
    image: Asset!
  }
  type ProductGridBlock {
    title: String!
    products: [Product!]!
  }
  type ArticleListBlock {
    title: String!
    articles: [Article!]!
  }
`

/** the list field of each node type */
export const listFields = {
  Asset: "assets",
  Author: "authors",
  Category: "categories",
  Tag: "tags",
  Brand: "brands",
  Review: "reviews",
  Article: "articles",
  Product: "products",
  Landing: "landings",
}
