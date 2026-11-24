// Writes the data of the benchmark API to ./data, one JSON object per line: the same posts as the
// Markdown benchmark (../benchmark/generate.mjs), with the body as HTML, like the REST API of a
// headless CMS returns it.
//
//   node generate.mjs [count] [--profile small|large] [--sections n]
//
//   small (default)  data/posts.jsonl: the posts of the Markdown site (about 2 KB of HTML each)
//   large            bigger pages, like the entries of a CMS with references: every post has
//                    20 extra sections (about 33 KB of HTML), an author, 1-2 categories, up to 6
//                    related posts, 8 images and SEO fields. The authors (data/authors.jsonl) and categories
//                    (data/categories.jsonl) are collections of their own, referenced by id.
//   --sections       the number of extra sections (default: 0 for small, 20 for large). The Markdown
//                    site gets the same bodies with `node generate.mjs <count> --sections <n>`.
import fs from "node:fs"
import path from "node:path"
import { generatePosts, textGenerator } from "../benchmark/posts.mjs"

const args = process.argv.slice(2)
const option = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args.splice(i, 2)[1]
}
const profile = option("--profile") ?? process.env.PROFILE ?? "small"
if (profile !== "small" && profile !== "large") throw new Error(`unknown profile "${profile}"`)
const large = profile === "large"
const sections = Number(option("--sections") ?? (large ? 20 : 0))
const count = Number(args[0] ?? process.env.N ?? 1000)
const dir = path.join(import.meta.dirname, "data")
fs.mkdirSync(dir, { recursive: true })

// the data was created (or changed) now: an API client that syncs changes fetches all of it
const updatedAt = new Date().toISOString()

/** writes the objects of an iterable to data/<name>.jsonl, 1,000 lines at a time */
function writeCollection(name, objects) {
  const file = path.join(dir, `${name}.jsonl`)
  const tmp = `${file}.tmp`
  const fd = fs.openSync(tmp, "w")
  let lines = []
  let written = 0
  const flush = () => {
    fs.writeSync(fd, lines.join(""))
    lines = []
  }
  for (const object of objects) {
    lines.push(JSON.stringify(object) + "\n")
    written++
    if (lines.length === 1000) flush()
  }
  flush()
  fs.closeSync(fd)
  // (a running API server reloads the file when it changes)
  fs.renameSync(tmp, file)
  return { written, bytes: fs.statSync(file).size }
}

const authorCount = 200
const categoryCount = 30

function* authors() {
  const { sentence, paragraph } = textGenerator(7)
  for (let id = 0; id < authorCount; id++)
    yield {
      id,
      slug: `author-${id}`,
      name: `Author ${id} ${sentence(2).slice(0, -1)}`,
      bio: paragraph(),
      avatar: {
        url: `https://images.example.com/authors/${id}.jpg`,
        alt: `Portrait of author ${id}`,
        width: 256,
        height: 256,
      },
      updatedAt,
    }
}

function* categories() {
  const { sentence } = textGenerator(11)
  for (let id = 0; id < categoryCount; id++)
    yield {
      id,
      slug: `category-${id}`,
      name: `Category ${id}`,
      description: sentence(12),
      updatedAt,
    }
}

/**
 * the references and media of a large post, from its index and the post count (related ids wrap
 * around: with fewer than 1,544 posts some coincide, and a post can have fewer than 6)
 */
function largeFields(post, alt) {
  const i = post.index
  const related = new Set()
  for (const offset of [1, 2, 3, 97, 389, 1543]) {
    const id = (i + offset) % count
    if (id !== i) related.add(id)
  }
  return {
    authorId: (i * 13) % authorCount,
    categoryIds: [i % categoryCount, (i * 7 + 3) % categoryCount].filter(
      (id, n, ids) => ids.indexOf(id) === n,
    ),
    relatedIds: [...related],
    images: Array.from({ length: 8 }, (_, n) => ({
      url: `https://images.example.com/posts/${i}/${n}.jpg`,
      alt: alt(),
      width: 1200,
      height: 800 - (n % 3) * 100,
    })),
    seo: {
      title: `${post.title} | Benchmark`,
      description: post.description,
      canonical: `https://example.com/posts/${post.name}/`,
      noindex: i % 50 === 0,
    },
  }
}

function* posts() {
  const { sentence } = textGenerator(13)
  const alt = () => sentence(6).slice(0, -1)
  for (const post of generatePosts(count, { sections }))
    yield {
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
      ...(large ? largeFields(post, alt) : {}),
    }
}

const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`
const written = writeCollection("posts", posts())
let summary = `${count} posts (${mb(written.bytes)})`
for (const [name, objects] of [
  ["authors", authors],
  ["categories", categories],
]) {
  const file = path.join(dir, `${name}.jsonl`)
  if (large) {
    const { written, bytes } = writeCollection(name, objects())
    summary += `, ${written} ${name} (${mb(bytes)})`
  } else fs.rmSync(file, { force: true })
}
// (for bench.mjs)
fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ count, profile, sections }) + "\n")
console.log(
  `generated ${summary} in ${dir}, ${profile} profile` +
    (sections ? `, ${sections} extra sections per post` : ""),
)
