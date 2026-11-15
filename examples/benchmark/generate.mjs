// Generates N markdown posts into ./content (same content for little-gatsby and Gatsby comparisons).
import fs from "node:fs"
import path from "node:path"

const count = Number(process.argv[2] ?? process.env.N ?? 1000)
const out = path.join(import.meta.dirname, "content")
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(out, { recursive: true })

let seed = 42
const rand = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296
const words =
  "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud exercitation ullamco laboris nisi aliquip ex ea commodo consequat duis aute irure in reprehenderit voluptate velit esse cillum fugiat nulla pariatur excepteur sint occaecat cupidatat non proident sunt culpa qui officia deserunt mollit anim id est laborum".split(
    " ",
  )
const tags = Array.from({ length: 20 }, (_, i) => `tag-${i}`)
const sentence = (n) => {
  const s = Array.from({ length: n }, () => words[Math.floor(rand() * words.length)]).join(" ")
  return s.charAt(0).toUpperCase() + s.slice(1) + "."
}
const paragraph = () =>
  Array.from({ length: 4 + Math.floor(rand() * 4) }, () =>
    sentence(8 + Math.floor(rand() * 10)),
  ).join(" ")

for (let i = 0; i < count; i++) {
  const date = new Date(Date.UTC(2015, 0, 1) + i * 3600_000 * 7).toISOString()
  const postTags = [tags[i % tags.length], tags[(i * 7) % tags.length]]
  const body = [
    paragraph(),
    `## ${sentence(4)}`,
    paragraph(),
    "```js\nconst answer = 42\nconsole.log(answer)\n```",
    `- ${sentence(5)}\n- ${sentence(6)}\n- ${sentence(4)}`,
    `### ${sentence(3)}`,
    paragraph(),
    `Read more in [another post](/posts/post-${(i + 1) % count}/).`,
  ].join("\n\n")
  const md = `---\ntitle: "Post ${i}: ${sentence(4).slice(0, -1)}"\ndate: "${date}"\ndescription: "${sentence(10)}"\ntags: [${postTags.map((t) => `"${t}"`).join(", ")}]\n---\n\n${body}\n`
  fs.writeFileSync(path.join(out, `post-${i}.md`), md)
}
console.log(`generated ${count} posts in ${out}`)
