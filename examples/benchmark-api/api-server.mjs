#!/usr/bin/env node
// The benchmark API: a JSON REST API like the one of a headless CMS, serving the posts of
// ./data/posts.jsonl (written by generate.mjs).
//
//   node api-server.mjs              PORT (default 4100), API_LATENCY_MS (default 0) per request
//
//   GET   /posts?page=1&per_page=100   { data, page, perPage, total, totalPages, syncedAt }
//         &updated_since=<ISO date>    only posts changed since then (an earlier response's syncedAt)
//   GET   /posts/ids                   { ids, syncedAt }: the ids of all posts
//   GET   /posts/:id                   one post
//   PATCH /posts/:id                   changes the fields in the JSON body, sets updatedAt, saves the file
//
// The file is read again when it changes, e.g. when generate.mjs runs while the server is up.
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import readline from "node:readline"

const port = Number(process.env.PORT ?? 4100)
const latency = Number(process.env.API_LATENCY_MS ?? 0)
const file = path.join(import.meta.dirname, "data", "posts.jsonl")
const maxPerPage = 100

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/** posts in id order */
let posts = []
let byId = new Map()
let loadedMtime = -1
let loading

async function load() {
  const mtime = fs.statSync(file).mtimeMs
  const next = []
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
  for await (const line of lines) if (line) next.push(JSON.parse(line))
  next.sort((a, b) => a.id - b.id)
  posts = next
  byId = new Map(next.map((post) => [post.id, post]))
  loadedMtime = mtime
  console.log(`api: ${posts.length} posts from ${path.relative(process.cwd(), file)}`)
}

async function ensureLoaded() {
  let mtime
  try {
    mtime = fs.statSync(file).mtimeMs
  } catch {
    throw new HttpError(503, `${file} does not exist: run "node generate.mjs <count>"`)
  }
  if (mtime === loadedMtime) return
  loading ??= load().finally(() => (loading = undefined))
  await loading
}

function save() {
  // (posts are written in chunks: all of them may not fit into one string)
  const tmp = `${file}.tmp`
  const fd = fs.openSync(tmp, "w")
  for (let i = 0; i < posts.length; i += 1000)
    fs.writeSync(
      fd,
      posts
        .slice(i, i + 1000)
        .map((post) => JSON.stringify(post) + "\n")
        .join(""),
    )
  fs.closeSync(fd)
  fs.renameSync(tmp, file)
  loadedMtime = fs.statSync(file).mtimeMs
}

function send(res, status, body) {
  const json = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(json),
  })
  res.end(json)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw new HttpError(400, "the request body is not JSON")
  }
}

function getPost(id) {
  const post = byId.get(Number(id))
  if (!post) throw new HttpError(404, `no post with id ${id}`)
  return post
}

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost")
  await ensureLoaded()
  // a client that asks for the changes since this time gets every change made after this response
  // (changes made in the same millisecond come again: updated_since includes it)
  const syncedAt = new Date().toISOString()
  const match = /^\/posts(?:\/([^/]+))?\/?$/.exec(url.pathname)
  if (!match) throw new HttpError(404, `not found: ${url.pathname}`)
  const [, id] = match

  if (req.method === "GET" && !id) {
    let list = posts
    const since = url.searchParams.get("updated_since")
    if (since) {
      const date = new Date(since)
      if (Number.isNaN(date.getTime())) throw new HttpError(400, `invalid updated_since: ${since}`)
      const iso = date.toISOString()
      list = posts.filter((post) => post.updatedAt >= iso)
    }
    const perPage = Math.min(
      maxPerPage,
      Math.max(1, Number(url.searchParams.get("per_page")) || 10),
    )
    const page = Math.max(1, Number(url.searchParams.get("page")) || 1)
    return send(res, 200, {
      data: list.slice((page - 1) * perPage, page * perPage),
      page,
      perPage,
      total: list.length,
      totalPages: Math.ceil(list.length / perPage),
      syncedAt,
    })
  }
  if (req.method === "GET" && id === "ids") {
    return send(res, 200, { ids: posts.map((post) => post.id), syncedAt })
  }
  if (req.method === "GET") return send(res, 200, getPost(id))
  if (req.method === "PATCH") {
    const post = getPost(id)
    const { id: _id, ...changes } = await readBody(req)
    Object.assign(post, changes, { updatedAt: new Date().toISOString() })
    save()
    return send(res, 200, post)
  }
  throw new HttpError(405, `${req.method} is not supported`)
}

const server = http.createServer(async (req, res) => {
  try {
    if (latency > 0) await new Promise((resolve) => setTimeout(resolve, latency))
    await handle(req, res)
  } catch (error) {
    send(res, error.status ?? 500, { error: error.message })
  }
})

server.listen(port, "127.0.0.1", async () => {
  console.log(`api: listening on http://127.0.0.1:${port}${latency ? ` (+${latency} ms)` : ""}`)
  // load the posts now instead of during the first request
  await ensureLoaded().catch((error) => console.warn(`api: ${error.message}`))
  console.log("api: ready")
})
