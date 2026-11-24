// The benchmark posts: the same content for the Markdown site (generate.mjs) and the API site
// (../benchmark-api). Each post is yielded as Markdown and as the HTML gatsby-transformer-remark
// renders from it.
//
// `sections` adds that many sections (a heading, paragraphs and a list or code block) to every post,
// for bigger pages. They come from a second random sequence per post: the rest of the content is
// the same with any number of sections.

const words =
  "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud exercitation ullamco laboris nisi aliquip ex ea commodo consequat duis aute irure in reprehenderit voluptate velit esse cillum fugiat nulla pariatur excepteur sint occaecat cupidatat non proident sunt culpa qui officia deserunt mollit anim id est laborum".split(
    " ",
  )
const tags = Array.from({ length: 20 }, (_, i) => `tag-${i}`)

/** a pseudo-random text generator: the same seed gives the same text */
export function textGenerator(seed) {
  const rand = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296
  const sentence = (n) => {
    const s = Array.from({ length: n }, () => words[Math.floor(rand() * words.length)]).join(" ")
    return s.charAt(0).toUpperCase() + s.slice(1) + "."
  }
  const paragraph = () =>
    Array.from({ length: 4 + Math.floor(rand() * 4) }, () =>
      sentence(8 + Math.floor(rand() * 10)),
    ).join(" ")
  return { rand, sentence, paragraph }
}

/** the extra sections of a post, as Markdown, HTML and text (see generatePosts) */
function extraSections(index, count) {
  const { rand, sentence, paragraph } = textGenerator(((index + 1) * 2654435761) % 4294967296)
  const markdown = []
  const html = []
  const text = []
  for (let s = 0; s < count; s++) {
    const heading = sentence(3 + Math.floor(rand() * 3))
    const paragraphs = [paragraph(), paragraph()]
    const after = paragraph()
    markdown.push(`## ${heading}`, ...paragraphs)
    html.push(`<h2>${heading}</h2>`, ...paragraphs.map((p) => `<p>${p}</p>`))
    text.push(heading, ...paragraphs)
    if (s % 2 === 0) {
      const items = Array.from({ length: 3 + Math.floor(rand() * 3) }, () => sentence(6))
      markdown.push(items.map((item) => `- ${item}`).join("\n"))
      html.push(`<ul>\n${items.map((item) => `<li>${item}</li>`).join("\n")}\n</ul>`)
      text.push(...items)
    } else {
      // (no identifiers mixing letters and digits: remark's timeToRead counts them as two words)
      const code = `const value = ${index + s}\nconsole.log(value * 2)`
      markdown.push("```js\n" + code + "\n```")
      html.push(`<pre><code class="language-js">${code}\n</code></pre>`)
      text.push(code)
    }
    markdown.push(after)
    html.push(`<p>${after}</p>`)
    text.push(after)
  }
  return { markdown, html, text }
}

export function* generatePosts(count, { sections = 0 } = {}) {
  const { sentence, paragraph } = textGenerator(42)

  for (let i = 0; i < count; i++) {
    const date = new Date(Date.UTC(2015, 0, 1) + i * 3600_000 * 7).toISOString()
    const postTags = [tags[i % tags.length], tags[(i * 7) % tags.length]]
    // (the order of the rand() calls decides the content: keep it)
    const intro = paragraph()
    const h2 = sentence(4)
    const middle = paragraph()
    const code = "const answer = 42\nconsole.log(answer)"
    const items = [sentence(5), sentence(6), sentence(4)]
    const h3 = sentence(3)
    const outro = paragraph()
    const link = `/posts/post-${(i + 1) % count}/`
    const title = `Post ${i}: ${sentence(4).slice(0, -1)}`
    const description = sentence(10)
    const extra = sections > 0 ? extraSections(i, sections) : { markdown: [], html: [], text: [] }

    const markdown = [
      intro,
      `## ${h2}`,
      middle,
      "```js\n" + code + "\n```",
      items.map((item) => `- ${item}`).join("\n"),
      `### ${h3}`,
      outro,
      ...extra.markdown,
      `Read more in [another post](${link}).`,
    ].join("\n\n")
    const html = [
      `<p>${intro}</p>`,
      `<h2>${h2}</h2>`,
      `<p>${middle}</p>`,
      `<pre><code class="language-js">${code}\n</code></pre>`,
      `<ul>\n${items.map((item) => `<li>${item}</li>`).join("\n")}\n</ul>`,
      `<h3>${h3}</h3>`,
      `<p>${outro}</p>`,
      ...extra.html,
      `<p>Read more in <a href="${link}">another post</a>.</p>`,
    ].join("\n")
    const text = [
      intro,
      h2,
      middle,
      code,
      ...items,
      h3,
      outro,
      ...extra.text,
      "Read more in another post.",
    ]

    yield {
      index: i,
      name: `post-${i}`,
      title,
      date,
      description,
      tags: postTags,
      markdown,
      html,
      // what gatsby-transformer-remark computes from the Markdown
      excerpt: prune(text.join(" "), 140, "…"),
      timeToRead: Math.max(1, Math.round(text.join(" ").match(/[A-Za-z0-9]+/g).length / 265)),
    }
  }
}

/** underscore.string's prune (gatsby-transformer-remark's plain `excerpt`) */
function prune(str, length, pruneStr) {
  if (str.length <= length) return str
  let template = str
    .slice(0, length + 1)
    .replace(/.(?=\W*\w*$)/g, (c) => (c.toUpperCase() !== c.toLowerCase() ? "A" : " "))
  if (/\w\w/.test(template.slice(-2))) template = template.replace(/\s*\S+$/, "")
  else template = template.slice(0, -1).trimEnd()
  return (template + pruneStr).length > str.length ? str : str.slice(0, template.length) + pruneStr
}
