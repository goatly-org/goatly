// Writes the posts of the benchmark API to ./data/posts.jsonl, one JSON object per line: the same
// posts as the Markdown benchmark (../benchmark/generate.mjs), with the body as HTML, like the REST
// API of a headless CMS returns it.
import fs from "node:fs"
import path from "node:path"
import { generatePosts } from "../benchmark/posts.mjs"

const count = Number(process.argv[2] ?? process.env.N ?? 1000)
const file = path.join(import.meta.dirname, "data", "posts.jsonl")
fs.mkdirSync(path.dirname(file), { recursive: true })

// the posts were created (or changed) now: an API client that syncs changes fetches all of them
const updatedAt = new Date().toISOString()
const tmp = `${file}.tmp`
const fd = fs.openSync(tmp, "w")
let lines = []
const flush = () => {
  fs.writeSync(fd, lines.join(""))
  lines = []
}
for (const post of generatePosts(count)) {
  lines.push(
    JSON.stringify({
      id: post.index,
      slug: post.name,
      title: post.title,
      date: post.date,
      updatedAt,
      description: post.description,
      tags: post.tags,
      excerpt: post.excerpt,
      readingTime: post.timeToRead,
      body: post.html,
    }) + "\n",
  )
  if (lines.length === 1000) flush()
}
flush()
fs.closeSync(fd)
// (a running API server reloads the file when it changes)
fs.renameSync(tmp, file)
console.log(`generated ${count} posts in ${file}`)
