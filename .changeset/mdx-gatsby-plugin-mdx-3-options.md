---
"@goatly/mdx": minor
---

Add gatsby-plugin-mdx 3's `shouldBlockNodeFromTransformation` option: a `File` node for which it returns `true` gets no `Mdx` node. `mdFormat` can also be a function of the file's path, so that some Markdown files are compiled as MDX and others as Markdown.
