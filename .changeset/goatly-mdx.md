---
"@goatly/mdx": minor
"goatly": patch
---

Add `@goatly/mdx`: MDX 3 for goatly, with gatsby-plugin-mdx 5's `Mdx` nodes and fields, `mdxOptions`, `gatsbyRemarkPlugins`, `src/pages/*.mdx` pages and `?__contentFilePath=` templates. Each file is compiled once for each change of its contents, and `excerpt` and `tableOfContents` read what that compile kept instead of compiling the file again. `Mdx` also gets `headings`, `timeToRead` and `wordCount`, and `.md` files can be compiled as Markdown. Install it in place of gatsby-plugin-mdx, or under its name. goatly now runs its transforms (such as `graphql` tags) on the modules of other page extensions too, such as `.mdx`.
