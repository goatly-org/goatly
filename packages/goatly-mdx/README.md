# @goatly/mdx

[MDX 3](https://mdxjs.com) for [goatly](../goatly), with the nodes, options and templates of
[gatsby-plugin-mdx](https://www.gatsbyjs.com/plugins/gatsby-plugin-mdx/) 5: the same `Mdx` nodes
and fields, `mdxOptions`, `gatsbyRemarkPlugins`, `src/pages/*.mdx` pages and the
`` `${template}?__contentFilePath=${file}` `` page components. Each file is compiled once for each
change of its contents, and the fields of the `Mdx` type read what that compile kept.

It is not gatsby-plugin-mdx: it compiles with `@mdx-js/mdx` 3 (unified 11, remark 15) instead of 2,
and doesn't depend on gatsby-plugin-mdx. See [Differences to gatsby-plugin-mdx](#differences-to-gatsby-plugin-mdx).

- [Installation](#installation)
- [Plugin options](#plugin-options)
- [The Mdx type](#the-mdx-type)
- [Pages](#pages)
- [Markdown files](#markdown-files)
- [How it works](#how-it-works)
- [Differences to gatsby-plugin-mdx](#differences-to-gatsby-plugin-mdx)

## Installation

Requirements: goatly, Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or Bun 1.4. Install it in
place of gatsby-plugin-mdx, with `@mdx-js/react` (2 or 3) for `MDXProvider`:

```json
{
  "dependencies": {
    "gatsby": "npm:goatly@^0.4.0",
    "@goatly/mdx": "^0.4.0",
    "@mdx-js/react": "^3.1.1"
  }
}
```

```ts
// gatsby-config.ts
import remarkGfm from "remark-gfm"

export default {
  plugins: [
    { resolve: "@goatly/source-filesystem", options: { name: "posts", path: "./content/posts" } },
    {
      resolve: "@goatly/mdx",
      options: {
        mdxOptions: { remarkPlugins: [remarkGfm] },
        gatsbyRemarkPlugins: ["gatsby-remark-images", "gatsby-remark-autolink-headers"],
      },
    },
  ],
}
```

Or under the old name, so that `resolve: "gatsby-plugin-mdx"` keeps working, in your gatsby-config
and in a theme's (e.g. `@lekoarts/gatsby-theme-minimal-blog` or `gatsby-theme-carbon`):

```json
{
  "dependencies": {
    "gatsby": "npm:goatly@^0.4.0",
    "gatsby-plugin-mdx": "npm:@goatly/mdx@^0.4.0"
  }
}
```

The plugin runs as gatsby-plugin-mdx (`"goatly": { "runsAs": "gatsby-plugin-mdx" }`), so its nodes
have gatsby-plugin-mdx's ids and owner. List it instead of gatsby-plugin-mdx, not next to it: goatly
stops a build whose plugins list both.

## Plugin options

| Option                              | Default           | Description                                                                                                                                                                          |
| ----------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `extensions`                        | `[".mdx"]`        | The extensions of the files that are compiled, with their dot. Add `".md"` to compile Markdown files too ([Markdown files](#markdown-files)).                                        |
| `mdxOptions`                        | `{}`              | [Options of `@mdx-js/mdx` 3](https://mdxjs.com/packages/mdx/#processoroptions): `remarkPlugins`, `rehypePlugins`, `recmaPlugins`, `remarkRehypeOptions`, …                           |
| `gatsbyRemarkPlugins`               | `[]`              | gatsby-remark-\* plugins, as gatsby-transformer-remark's `plugins`. Each gets the file's `Mdx` node as `markdownNode`.                                                               |
| `provider`                          | `"@mdx-js/react"` | The module that MDX content gets its components from (`useMDXComponents`), so that `MDXProvider` works. `false`: components only from the `components` prop.                         |
| `mdFormat`                          | `"md"`            | How files with a Markdown extension (`.md`, `.markdown`) are compiled: as Markdown (`"md"`) or as MDX (`"mdx"`). Or a function of the file's absolute path that returns one of them. |
| `shouldBlockNodeFromTransformation` |                   | gatsby-plugin-mdx 3's option: a function of a `File` node. A file for which it returns `true` gets no `Mdx` node.                                                                    |

`mdxOptions.jsx`, `jsxRuntime` and `useDynamicImport` have no effect: the output is JavaScript
without JSX, with the automatic runtime of the site's `jsxImportSource` (React, or Preact and
Redact with `@goatly/preact` and `@goatly/redact`).

## The Mdx type

`Mdx` nodes are made of the `File` nodes of the `extensions`, as gatsby-plugin-mdx 5 makes them:
`body` (the file without its frontmatter), `frontmatter` (YAML), `internal.contentFilePath`, and the
`File` node as their parent. Their fields:

| Field                                | Description                                                                                                                                                     |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `excerpt(pruneLength: Int = 140)`    | The start of the text, as gatsby-plugin-mdx gives it.                                                                                                           |
| `tableOfContents(maxDepth: Int = 6)` | `{ items: [{ url, title, items }] }`, as gatsby-plugin-mdx gives it.                                                                                            |
| `headings(depth: MdxHeadingLevels)`  | Every heading: `{ id, value, depth }`, as gatsby-transformer-remark's `MarkdownRemark.headings`. `id` is set by plugins such as gatsby-remark-autolink-headers. |
| `timeToRead`                         | Minutes, at 265 words a minute (at least 1), as in gatsby-transformer-remark.                                                                                   |
| `wordCount { words }`                | The words of the text, as `Intl.Segmenter` finds them.                                                                                                          |

## Pages

- **MDX files in `src/pages`** are pages, with their `export const query = graphql`…`` and `Head`.
  Their page context has their `frontmatter`.
- **Templates**: a page whose component is `` `${template}?__contentFilePath=${node.internal.contentFilePath}` ``
  renders the template with the compiled MDX content as its `children`. The template's other
  exports (`Head`, the page query, `config`) are its own. The template is compiled once and shared
  by all of its pages.

In `goatly develop`, editing an MDX file updates the page without a reload.

## Markdown files

With `.md` in `extensions`, Markdown files get `Mdx` nodes and are compiled as Markdown (MDX 3's
`format: "md"`): `<`, `{` and HTML are what they are in Markdown, not JSX. This is a way to move a
gatsby-transformer-remark site to MDX components one file at a time. Rename `markdownRemark` to
`mdx` in its queries, and render `children` instead of `dangerouslySetInnerHTML={{ __html: html }}`.

goatly warns when `.md` is in `extensions` and gatsby-transformer-remark is a plugin too: each
Markdown file would get a `MarkdownRemark` and an `Mdx` node.

## How it works

- **One compile per change.** A file is compiled with `@mdx-js/mdx` 3 once for its contents and the
  plugin options. The result is the JavaScript module and what the `Mdx` fields need: the start of
  the text (cut at any `pruneLength` when it is queried), the headings of the table of contents (made
  for any `maxDepth`), all headings and the word count. It is kept in goatly's plugin cache, which
  the bundler, the query workers and the main process share: the client and the SSR builds use the
  same compile, the fields don't compile the file again, and a warm build compiles only the files
  that changed. gatsby-plugin-mdx compiles a file with all of its plugins for the query extraction,
  for each bundle and for each `excerpt` and `tableOfContents`.
- **Processors are built once** per process, not for each field.
- **Query extraction** compiles an MDX page without plugins: it only reads its `export`s.
- **With gatsby-remark plugins**, `goatly build` compiles the files in `onPreBuild`, before the
  bundles, because the plugins need the files' nodes and the bundler's process has none. Without
  them, the bundler compiles the files while the page queries run.
- **Frontmatter** is replaced by empty lines in what is compiled, so that errors name the file's own
  lines.

## Differences to gatsby-plugin-mdx

- **MDX 3**: see the [MDX 3 migration guide](https://mdxjs.com/migrating/v3/). Remark and rehype
  plugins in `mdxOptions` must be for unified 11 (remark-gfm 4, remark-math 6, …; gatsby-plugin-mdx 5
  needs remark-gfm 3). `@mdx-js/react` 2 works, and 3 is recommended.
- **gatsby-remark plugins** get remark 15's tree. gatsby-remark-images, -autolink-headers, -prismjs,
  -copy-linked-files and -smartypants are tested. As in gatsby-plugin-mdx, HTML in MDX is JSX, not
  an `html` node, so plugins that change HTML in the text (gatsby-remark-responsive-iframe) don't
  see it.
- **`wordCount`** has `words` only, not `paragraphs` and `sentences`.
- **An MDX file without an `Mdx` node** (imported from outside the sourced folders) is compiled
  too, without a `markdownNode` for gatsby-remark plugins. gatsby-plugin-mdx stops the build for
  a template page of such a file, and serves other such files uncompiled.
- **`compileMDX` and `compileMDXWithCustomOptions`** are not exported. The package exports
  `MdxCompiler` and `mdxVitePlugin` instead.
