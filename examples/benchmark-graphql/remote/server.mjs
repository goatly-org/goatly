#!/usr/bin/env node
// The benchmark GraphQL API: a headless CMS with nine node types (see data.mjs), answered by
// graphql-js – what a source plugin built with gatsby-graphql-source-toolkit pages through.
//
//   PAGES=100000 node remote/server.mjs     PORT (default 4200), API_LATENCY_MS (default 0),
//                                           PROFILE=large (bigger entries, see data.mjs)
//
//   POST /graphql   { query, variables }    → { data } | { errors }
//   GET  /                                  { pages, counts }
//
// It runs in its own process: sourcing is measured without the work of the API.
import http from "node:http"
import { buildSchema, graphql } from "graphql"
import { counts, generators, large, listFields, typeDefs } from "./data.mjs"

const port = Number(process.env.PORT ?? 4200)
const latency = Number(process.env.API_LATENCY_MS ?? 0)
const pages = Number(process.env.PAGES ?? 1000)
const n = counts(pages)
const maxLimit = 100

const schema = buildSchema(typeDefs)
const rootValue = {
  counts: () => Object.entries(n).map(([type, count]) => ({ type, count })),
}
for (const [type, field] of Object.entries(listFields)) {
  rootValue[field] = ({ limit, offset }) => {
    const end = Math.min(n[type], offset + Math.min(limit, maxLimit))
    const list = []
    for (let i = Math.max(0, offset); i < end; i++) list.push(generators[type](i, n))
    return list
  }
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })

const server = http.createServer(async (req, res) => {
  const send = (status, body) => {
    const json = JSON.stringify(body)
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(json),
    })
    res.end(json)
  }
  try {
    if (latency) await new Promise((resolve) => setTimeout(resolve, latency))
    if (req.method === "GET")
      return send(200, { pages, profile: large ? "large" : "small", counts: n })
    if (req.method !== "POST" || !req.url?.startsWith("/graphql"))
      return send(404, { errors: [{ message: "POST /graphql" }] })
    const { query, variables } = JSON.parse(await readBody(req))
    send(200, await graphql({ schema, source: query, rootValue, variableValues: variables }))
  } catch (e) {
    send(500, { errors: [{ message: e?.message ?? String(e) }] })
  }
})
server.listen(port, "127.0.0.1", () => {
  const total = Object.values(n).reduce((a, b) => a + b, 0)
  console.log(
    `benchmark GraphQL API on http://127.0.0.1:${port}/graphql: ${total} entries of ${Object.keys(n).length} types for about ${pages} pages${large ? " (large profile)" : ""}`,
  )
})
