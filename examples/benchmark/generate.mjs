// Generates N markdown posts into ./content (same content for little-gatsby and Gatsby comparisons).
//
//   node generate.mjs [count] [--sections n]   n extra sections per post (bigger pages, see posts.mjs)
import fs from "node:fs"
import path from "node:path"
import { generatePosts } from "./posts.mjs"

const args = process.argv.slice(2)
const sectionsAt = args.indexOf("--sections")
const sections = sectionsAt === -1 ? 0 : Number(args.splice(sectionsAt, 2)[1])
const count = Number(args[0] ?? process.env.N ?? 1000)
const out = path.join(import.meta.dirname, "content")
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })

for (const post of generatePosts(count, { sections })) {
  const md = `---\ntitle: "${post.title}"\ndate: "${post.date}"\ndescription: "${post.description}"\ntags: [${post.tags.map((t) => `"${t}"`).join(", ")}]\n---\n\n${post.markdown}\n`
  fs.writeFileSync(path.join(out, `${post.name}.md`), md)
}
// (for ../benchmark-api/bench.mjs, outside content: gatsby-source-filesystem would source it)
fs.writeFileSync(
  path.join(import.meta.dirname, "content.meta.json"),
  JSON.stringify({ count, sections }) + "\n",
)
console.log(
  `generated ${count} posts${sections ? ` with ${sections} extra sections` : ""} in ${out}`,
)
