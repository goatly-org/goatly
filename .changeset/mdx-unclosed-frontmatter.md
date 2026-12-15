---
"@goatly/mdx": patch
---

Read frontmatter that has no closing `---` to the end of the file, as gatsby-plugin-mdx (gray-matter) does, instead of reading the file as content without frontmatter. Frontmatter now also ends only at a line that is `---` (or `...`), not at a line that ends with it, such as `title: Wait...`.
