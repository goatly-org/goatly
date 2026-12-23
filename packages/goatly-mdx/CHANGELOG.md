# @goatly/mdx

## 0.5.0

### Minor Changes

- [#247](https://github.com/goatly-org/goatly/pull/247) [`ce90b11`](https://github.com/goatly-org/goatly/commit/ce90b11f39e7e517a9eff220a2f33dc05b387c70) Thanks [@Pyrax](https://github.com/Pyrax)! - Add `@goatly/mdx`: MDX 3 for goatly, with gatsby-plugin-mdx 5's `Mdx` nodes and fields, `mdxOptions`, `gatsbyRemarkPlugins`, `src/pages/*.mdx` pages and `?__contentFilePath=` templates. Each file is compiled once for each change of its contents, and `excerpt` and `tableOfContents` read what that compile kept instead of compiling the file again. `Mdx` also gets `headings`, `timeToRead` and `wordCount`, and `.md` files can be compiled as Markdown. Install it in place of gatsby-plugin-mdx, or under its name. goatly now runs its transforms (such as `graphql` tags) on the modules of other page extensions too, such as `.mdx`.

- [#268](https://github.com/goatly-org/goatly/pull/268) [`e7a6c08`](https://github.com/goatly-org/goatly/commit/e7a6c08f973d304e700c22b37dfa06dfbc2fc5ec) Thanks [@Pyrax](https://github.com/Pyrax)! - Compile `.md` files as MDX by default (`mdFormat: "mdx"`), as gatsby-plugin-mdx 5 does: JSX in a `.md` file was rendered as text before. To compile `.md` files as Markdown, as @goatly/mdx 0.4.0 did by default, set `mdFormat: "md"`.

### Patch Changes

- [#266](https://github.com/goatly-org/goatly/pull/266) [`5b837d1`](https://github.com/goatly-org/goatly/commit/5b837d1a38a522668f805ce70506c9116741bb63) Thanks [@Pyrax](https://github.com/Pyrax)! - Read frontmatter that has no closing `---` to the end of the file, as gatsby-plugin-mdx (gray-matter) does, instead of reading the file as content without frontmatter. Frontmatter now also ends only at a line that is `---` (or `...`), not at a line that ends with it, such as `title: Wait...`.
