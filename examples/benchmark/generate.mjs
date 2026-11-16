// Generates N markdown posts into ./content (same content for little-gatsby and Gatsby comparisons).
import fs from "node:fs"
import path from "node:path"
import { generatePosts } from "./posts.mjs"

const count = Number(process.argv[2] ?? process.env.N ?? 1000)
const out = path.join(import.meta.dirname, "content")
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })

for (const post of generatePosts(count)) {
  const md = `---\ntitle: "${post.title}"\ndate: "${post.date}"\ndescription: "${post.description}"\ntags: [${post.tags.map((t) => `"${t}"`).join(", ")}]\n---\n\n${post.markdown}\n`
  fs.writeFileSync(path.join(out, `${post.name}.md`), md)
}
console.log(`generated ${count} posts in ${out}`)
