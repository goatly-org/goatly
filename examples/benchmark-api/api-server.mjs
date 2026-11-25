#!/usr/bin/env node
// The benchmark API: a JSON REST API like the one of a headless CMS, serving the collections of
// ./data/<collection>.jsonl (written by generate.mjs): posts, and with the large profile authors and
// categories.
//
//   node api-server.mjs              PORT (default 4100), API_LATENCY_MS (default 0) per request
//
//   GET   /                                  { collections: { posts: 20000, ... } }
//   GET   /:collection?page=1&per_page=100   { data, page, perPage, total, totalPages, syncedAt }
//         &updated_since=<ISO date>          only entries changed since then (an earlier syncedAt)
//   GET   /:collection/ids                   { ids, syncedAt }: the ids of all entries
//   GET   /:collection/:id                   one entry
//   PATCH /:collection/:id                   changes the fields in the JSON body, sets updatedAt,
//                                            saves the file
//
// A file is read again when it changes, e.g. when generate.mjs runs while the server is up. Its
// entries may then all have changed: an updated_since from before the reload gets all of them.
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import readline from "node:readline"

const port = Number(process.env.PORT ?? 4100)
const latency = Number(process.env.API_LATENCY_MS ?? 0)
const dir = path.join(import.meta.dirname, "data")
const maxPerPage = 100

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/**
 * name → { file, entries (in id order), byId, mtime, loading, replacedAt }: replacedAt is when the
 * entries were last read from the file (not when the server saved its own changes)
 */
const collections = new Map()

function collectionNames() {
  let files = []
  try {
    files = fs.readdirSync(dir)
  } catch {}
  const names = files.filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -".jsonl".length))
  if (!names.includes("posts"))
    throw new HttpError(503, `${dir}/posts.jsonl does not exist: run "node generate.mjs <count>"`)
  return names
}

async function load(collection) {
  const mtime = fs.statSync(collection.file).mtimeMs
  const next = []
  const lines = readline.createInterface({
    input: fs.createReadStream(collection.file),
    crlfDelay: Infinity,
  })
  for await (const line of lines) if (line) next.push(JSON.parse(line))
  next.sort((a, b) => a.id - b.id)
  collection.entries = next
  collection.byId = new Map(next.map((entry) => [entry.id, entry]))
  collection.mtime = mtime
  collection.replacedAt = new Date().toISOString()
  console.log(
    `api: ${next.length} ${collection.name} from ${path.relative(process.cwd(), collection.file)}`,
  )
}

async function getCollection(name) {
  const file = path.join(dir, `${name}.jsonl`)
  let mtime
  try {
    mtime = fs.statSync(file).mtimeMs
  } catch {
    collections.delete(name)
    if (name === "posts") collectionNames()
    throw new HttpError(404, `no collection "${name}"`)
  }
  let collection = collections.get(name)
  if (!collection) {
    collection = { name, file, entries: [], byId: new Map(), mtime: -1 }
    collections.set(name, collection)
  }
  // (again until the loaded file is the one this request saw or a newer one: a load that started
  // before the file changed reads the older file)
  while (mtime !== collection.mtime) {
    collection.loading ??= load(collection).finally(() => (collection.loading = undefined))
    await collection.loading
    try {
      mtime = fs.statSync(file).mtimeMs
    } catch {
      throw new HttpError(404, `no collection "${name}"`)
    }
  }
  return collection
}

function save(collection) {
  // (entries are written in chunks: all of them may not fit into one string)
  const tmp = `${collection.file}.tmp`
  const fd = fs.openSync(tmp, "w")
  const { entries } = collection
  for (let i = 0; i < entries.length; i += 1000)
    fs.writeSync(
      fd,
      entries
        .slice(i, i + 1000)
        .map((entry) => JSON.stringify(entry) + "\n")
        .join(""),
    )
  fs.closeSync(fd)
  fs.renameSync(tmp, collection.file)
  collection.mtime = fs.statSync(collection.file).mtimeMs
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
  let body
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw new HttpError(400, "the request body is not JSON")
  }
  if (body === null || typeof body !== "object" || Array.isArray(body))
    throw new HttpError(400, "the request body is not a JSON object")
  return body
}

function getEntry(collection, id) {
  const entry = collection.byId.get(Number(id))
  if (!entry) throw new HttpError(404, `no entry with id ${id} in ${collection.name}`)
  return entry
}

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost")
  // a client that asks for the changes since this time gets every change made after this response
  // (changes made in the same millisecond come again: updated_since includes it)
  const syncedAt = new Date().toISOString()
  if (url.pathname === "/" && req.method === "GET") {
    const counts = {}
    for (const name of collectionNames()) {
      try {
        counts[name] = (await getCollection(name)).entries.length
      } catch (error) {
        // (removed since it was listed)
        if (error.status !== 404 || name === "posts") throw error
      }
    }
    return send(res, 200, { collections: counts })
  }
  const match = /^\/([a-z][a-z0-9-]*)(?:\/([^/]+))?\/?$/.exec(url.pathname)
  if (!match) throw new HttpError(404, `not found: ${url.pathname}`)
  const [, name, id] = match
  // (the body first: nothing may reload the collection between finding an entry and saving it)
  const body = req.method === "PATCH" ? await readBody(req) : undefined
  const collection = await getCollection(name)

  if (req.method === "GET" && !id) {
    let list = collection.entries
    const since = url.searchParams.get("updated_since")
    if (since) {
      const date = new Date(since)
      if (Number.isNaN(date.getTime())) throw new HttpError(400, `invalid updated_since: ${since}`)
      const iso = date.toISOString()
      if (iso >= collection.replacedAt) list = list.filter((entry) => entry.updatedAt >= iso)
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
    return send(res, 200, { ids: collection.entries.map((entry) => entry.id), syncedAt })
  }
  if (req.method === "GET") return send(res, 200, getEntry(collection, id))
  if (req.method === "PATCH") {
    const entry = getEntry(collection, id)
    const { id: _id, ...changes } = body
    Object.assign(entry, changes, { updatedAt: new Date().toISOString() })
    save(collection)
    return send(res, 200, entry)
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
  // load the data now instead of during the first request
  try {
    for (const name of collectionNames()) await getCollection(name)
  } catch (error) {
    console.warn(`api: ${error.message}`)
  }
  console.log("api: ready")
})
