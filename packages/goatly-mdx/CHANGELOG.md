# @goatly/mdx

## 0.6.0

### Patch Changes

- [#302](https://github.com/goatly-org/goatly/pull/302) [`a484a06`](https://github.com/goatly-org/goatly/commit/a484a066aa1f4b287aa4ca58b9bb610b3e0cc8a9) Thanks [@Pyrax](https://github.com/Pyrax)! - Update dependencies: Vite 8.4.5, magic-string 1.5.3, js-yaml 5.6.1, devframe 1.6.0 and other patch releases.

- [#319](https://github.com/goatly-org/goatly/pull/319) [`9506864`](https://github.com/goatly-org/goatly/commit/9506864efbcbf693c45540482057518162ae94fb) Thanks [@Pyrax](https://github.com/Pyrax)! - Update dependencies, among them Vite 8.4.6, graphql 16.16 and MDX 3.2.

- [#283](https://github.com/goatly-org/goatly/pull/283) [`adbf886`](https://github.com/goatly-org/goatly/commit/adbf88689547746fa6623a8167f8ffc4e96d5b97) Thanks [@Pyrax](https://github.com/Pyrax)! - Update dependencies: Vite 8.4.4, magic-string 1.5.1, devframe 1.5.0 and smaller patch releases.

- [#286](https://github.com/goatly-org/goatly/pull/286) [`5e28827`](https://github.com/goatly-org/goatly/commit/5e28827b216276dcff9aaeddb56613343fc91007) Thanks [@Pyrax](https://github.com/Pyrax)! - Read frontmatter with js-yaml 5, with the schema of gray-matter's js-yaml 3 as before: timestamps still become dates, and merge keys and the YAML 1.1 tags (`!!binary`, `!!omap`, `!!pairs`, `!!set`) still load. Quoted values and lists or objects in brackets may still go on in a line without indentation, which js-yaml 5 alone rejects.

- [#307](https://github.com/goatly-org/goatly/pull/307) [`5dc2a5c`](https://github.com/goatly-org/goatly/commit/5dc2a5c245fded9cba5de938321d6b57b509079d) Thanks [@Pyrax](https://github.com/Pyrax)! - Match URL paths, layout names and the opening line of frontmatter in linear time, so that a very long run of slashes or spaces no longer slows them down.

- [#294](https://github.com/goatly-org/goatly/pull/294) [`6291979`](https://github.com/goatly-org/goatly/commit/62919799e5dee1db9e71b3bde46e214e79ebdf0b) Thanks [@Pyrax](https://github.com/Pyrax)! - Update the page in develop when an MDX or Markdown file outside of the site's directory changes, such as the `docs/` of a monorepo.

## 0.5.0

### Minor Changes

- [#247](https://github.com/goatly-org/goatly/pull/247) [`ce90b11`](https://github.com/goatly-org/goatly/commit/ce90b11f39e7e517a9eff220a2f33dc05b387c70) Thanks [@Pyrax](https://github.com/Pyrax)! - Add `@goatly/mdx`: MDX 3 for goatly, with gatsby-plugin-mdx 5's `Mdx` nodes and fields, `mdxOptions`, `gatsbyRemarkPlugins`, `src/pages/*.mdx` pages and `?__contentFilePath=` templates. Each file is compiled once for each change of its contents, and `excerpt` and `tableOfContents` read what that compile kept instead of compiling the file again. `Mdx` also gets `headings`, `timeToRead` and `wordCount`, and `.md` files can be compiled as Markdown. Install it in place of gatsby-plugin-mdx, or under its name. goatly now runs its transforms (such as `graphql` tags) on the modules of other page extensions too, such as `.mdx`.

- [#268](https://github.com/goatly-org/goatly/pull/268) [`e7a6c08`](https://github.com/goatly-org/goatly/commit/e7a6c08f973d304e700c22b37dfa06dfbc2fc5ec) Thanks [@Pyrax](https://github.com/Pyrax)! - Compile `.md` files as MDX by default (`mdFormat: "mdx"`), as gatsby-plugin-mdx 5 does: JSX in a `.md` file was rendered as text before. To compile `.md` files as Markdown, as @goatly/mdx 0.4.0 did by default, set `mdFormat: "md"`.

### Patch Changes

- [#266](https://github.com/goatly-org/goatly/pull/266) [`5b837d1`](https://github.com/goatly-org/goatly/commit/5b837d1a38a522668f805ce70506c9116741bb63) Thanks [@Pyrax](https://github.com/Pyrax)! - Read frontmatter that has no closing `---` to the end of the file, as gatsby-plugin-mdx (gray-matter) does, instead of reading the file as content without frontmatter. Frontmatter now also ends only at a line that is `---` (or `...`), not at a line that ends with it, such as `title: Wait...`.
