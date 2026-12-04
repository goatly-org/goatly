// A tiny stand-in for Contentful's Content Delivery API and its Images API, so that
// gatsby-source-contentful (and the contentful.js client it uses) can source a space without
// network access. It answers exactly the requests the plugin makes for an initial sync of one
// space with one locale: the space, its locales, its content types, the sync API, and the image
// files (every ?w=&h=&fm= variant of the Images API gets the same PNG).
//
// It is served over https, as the plugin talks https to its `host` (contentful.js could be told
// otherwise, but the access check of its pluginOptionsSchema and the Images API urls it builds
// can't): mock-cert.pem is a self-signed certificate for 127.0.0.1, made for this test only (its
// key is not a secret), which the build trusts with NODE_EXTRA_CA_CERTS=mock-cert.pem.
//
// test/contentful.e2e.test.ts starts it and passes its address to the build in CONTENTFUL_HOST.
// To try the fixture by hand: `node mock-contentful.mjs` prints the environment to build with.
import fs from "node:fs"
import https from "node:https"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const SPACE = "goatlyspace"
const ENV = "master"
const LOCALE = "en-US"
const here = path.dirname(fileURLToPath(import.meta.url))
const png = fs.readFileSync(path.join(here, "hero.png"))
export const CERT = path.join(here, "mock-cert.pem")

const link = (linkType, id) => ({ sys: { type: "Link", linkType, id } })
const sys = (type, id, extra = {}) => ({
  type,
  id,
  space: link("Space", SPACE),
  environment: link("Environment", ENV),
  createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-02T00:00:00.000Z",
  revision: 1,
  ...extra,
})
const localized = (fields) =>
  Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { [LOCALE]: v }]))
const richText = (...paragraphs) => ({
  nodeType: "document",
  data: {},
  content: paragraphs.map((text) => ({
    nodeType: "paragraph",
    data: {},
    content: [{ nodeType: "text", value: text, marks: [], data: {} }],
  })),
})

const contentTypes = [
  {
    sys: sys("ContentType", "blogPost"),
    name: "Blog Post",
    displayField: "title",
    description: "",
    fields: [
      { id: "title", name: "Title", type: "Symbol", localized: false, required: true },
      { id: "slug", name: "Slug", type: "Symbol", localized: false, required: true },
      { id: "description", name: "Description", type: "Text", localized: false, required: false },
      { id: "body", name: "Body", type: "RichText", localized: false, required: false },
      { id: "publishDate", name: "Publish Date", type: "Date", localized: false, required: false },
      {
        id: "heroImage",
        name: "Hero Image",
        type: "Link",
        linkType: "Asset",
        localized: false,
        required: false,
      },
    ],
  },
]

/** the asset, its file url as Contentful gives it: protocol-relative */
const asset = (origin) => ({
  sys: sys("Asset", "hero1"),
  fields: localized({
    title: "A purple hero",
    description: "",
    file: {
      url: `//${origin}/${SPACE}/hero1/abc/hero.png`,
      fileName: "hero.png",
      contentType: "image/png",
      details: { size: png.length, image: { width: 80, height: 40 } },
    },
  }),
})

const entries = [
  {
    sys: sys("Entry", "post1", { contentType: link("ContentType", "blogPost") }),
    fields: localized({
      title: "Hello from Contentful",
      slug: "hello-contentful",
      description: "The first post, sourced from a mock space.",
      body: richText("Rich text paragraph one.", "And a second paragraph."),
      publishDate: "2024-03-01",
      heroImage: link("Asset", "hero1"),
    }),
  },
  {
    sys: sys("Entry", "post2", { contentType: link("ContentType", "blogPost") }),
    fields: localized({
      title: "Second Contentful post",
      slug: "second-post",
      description: "Another one.",
      body: richText("Only one paragraph here."),
      publishDate: "2024-04-01",
      heroImage: link("Asset", "hero1"),
    }),
  },
]

const array = (items) => ({
  sys: { type: "Array" },
  total: items.length,
  skip: 0,
  limit: 1000,
  items,
})

/**
 * Starts the mock on 127.0.0.1 (port 0: any free port). Resolves with the server, its `host`
 * ("127.0.0.1:<port>", what the plugin's `host` option takes), the list of request urls, and
 * `deleteEntry(id)`, which deletes an entry from the space as an editor would.
 *
 * Sync tokens are "v<n>": the space after the first n deletions. The initial sync returns the
 * entries that are left, a sync with a token (a cached build) what changed since: the deletions
 * after the first n, as DeletedEntry items.
 */
export function startContentfulMock(port = 0) {
  const requests = []
  const deletions = []
  const deleteEntry = (id) => deletions.push(id)
  const tls = { cert: fs.readFileSync(CERT), key: fs.readFileSync(path.join(here, "mock-key.pem")) }
  const server = https.createServer(tls, (req, res) => {
    const url = new URL(req.url, "http://localhost")
    requests.push(req.url)
    const origin = req.headers.host
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/vnd.contentful.delivery.v1+json" })
      res.end(JSON.stringify(body))
    }
    if (url.pathname.endsWith(".png")) {
      res.writeHead(200, { "content-type": "image/png", "content-length": png.length })
      return res.end(png)
    }
    const base = `/spaces/${SPACE}`
    const envBase = `${base}/environments/${ENV}`
    // (contentful.js asks for the space with a trailing slash)
    switch (url.pathname.replace(/\/$/, "")) {
      case base:
        return json(200, { sys: { type: "Space", id: SPACE }, name: "Goatly mock space" })
      case `${envBase}/locales`:
      case `${base}/locales`:
        return json(
          200,
          array([
            {
              sys: { type: "Locale", id: "locale1", version: 1 },
              code: LOCALE,
              name: "English (United States)",
              default: true,
              fallbackCode: null,
            },
          ]),
        )
      case `${envBase}/content_types`:
        return json(200, array(contentTypes))
      case `${envBase}/sync`: {
        const token = url.searchParams.get("sync_token")
        const items = token
          ? deletions.slice(Number(token.slice(1))).map((id) => ({
              sys: sys("DeletedEntry", id, { deletedAt: "2024-05-01T00:00:00.000Z" }),
            }))
          : [asset(origin), ...entries.filter((e) => !deletions.includes(e.sys.id))]
        return json(200, {
          sys: { type: "Array" },
          items,
          nextSyncUrl: `https://${origin}${envBase}/sync?sync_token=v${deletions.length}`,
        })
      }
      default:
        return json(404, {
          sys: { type: "Error", id: "NotFound" },
          message: `The resource could not be found: ${url.pathname}`,
        })
    }
  })
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({ server, host: `127.0.0.1:${server.address().port}`, requests, deleteEntry })
    })
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { host } = await startContentfulMock(Number(process.env.PORT ?? 0))
  console.log(`CONTENTFUL_HOST=${host} NODE_EXTRA_CA_CERTS=${CERT}`)
}
