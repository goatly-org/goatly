# @goatly/compat-mdx

[gatsby-plugin-mdx](https://www.gatsbyjs.com/plugins/gatsby-plugin-mdx/) 5 for
[goatly](../goatly). gatsby-plugin-mdx compiles `.mdx` files, and wraps them in the page templates
of the `?__contentFilePath=` pattern, with two webpack loaders that it adds in
`onCreateWebpackConfig`. goatly has no webpack, so without this package the build fails on the
first MDX file. This package is gatsby-plugin-mdx with those loaders done by a Vite plugin.

## Installation

```bash
npm install @goatly/compat-mdx
```

Keep `gatsby-plugin-mdx` and `@mdx-js/react` 2 installed (as gatsby-plugin-mdx 5 requires). Nothing
else changes: with `@goatly/compat-mdx` installed, goatly loads it wherever `gatsby-plugin-mdx` is
listed, with the same options. That includes the gatsby-config of a theme (e.g.
`@lekoarts/gatsby-theme-minimal-blog`, `gatsby-theme-carbon`), which the site can't edit. `goatly
build --verbose` prints `Loading "@goatly/compat-mdx" in place of "gatsby-plugin-mdx"`, and without
the package goatly warns that it is missing. Listing `@goatly/compat-mdx` in `plugins` instead of
`gatsby-plugin-mdx` works too.

```js
// gatsby-config.mjs: unchanged
export default {
  plugins: [
    { resolve: "gatsby-source-filesystem", options: { name: "posts", path: "content/posts" } },
    {
      resolve: "gatsby-plugin-mdx",
      options: {
        extensions: [".mdx"],
        mdxOptions: { remarkPlugins: [remarkGfm] },
        gatsbyRemarkPlugins: ["gatsby-remark-autolink-headers"],
      },
    },
  ],
}
```

## What it does

The Node side is gatsby-plugin-mdx's own, unchanged (this package depends on it and re-exports its
APIs): the `Mdx` nodes of MDX files (`onCreateNode`), the `Mdx` type with `excerpt` and
`tableOfContents` (`createSchemaCustomization`), `frontmatter` in the page context of MDX pages
(`onCreatePage`), page queries in MDX files (`preprocessSource`), `.mdx` pages in `src/pages`
(`resolvableExtensions`) and the options and their validation (`extensions`, `gatsbyRemarkPlugins`,
`mdxOptions`). Only `onCreateWebpackConfig` is replaced, by `onCreateViteConfig` with a Vite plugin
that:

- compiles each MDX file with gatsby-plugin-mdx's `compileMDX` and the MDX options it builds from the
  plugin options: the remark and rehype plugins of `mdxOptions`, the `gatsbyRemarkPlugins` (with the
  Mdx node as `markdownNode`), the path prefix, unwrapped images, and `@mdx-js/react` as the
  provider, so `MDXProvider` components apply. The frontmatter is not part of the module, as in
  Gatsby. goatly's own transforms then run on the compiled module, so an MDX page's
  `export const query = graphql`…`` and `useStaticQuery` work as in other pages.
- gives page components like
  `` `${template}?__contentFilePath=${node.internal.contentFilePath}` `` (the Gatsby 5 pattern) the
  template, with the compiled MDX as its `children`. The template's other exports (`Head`, the page
  query, `config`) are its own.

In `goatly develop`, editing an MDX file updates the page without a reload.

The main entry exports gatsby-plugin-mdx's `compileMDX` and `compileMDXWithCustomOptions` (for
custom resolvers), and `mdxVitePlugin`.

## Differences to gatsby-plugin-mdx

- `mdxOptions.jsx` has no effect: the compiled MDX is always JavaScript without JSX (Gatsby compiles
  JSX in it with Babel afterwards, which gives the same).
- An MDX file that no `Mdx` node exists for (e.g. one imported from outside the
  gatsby-source-filesystem folders) is compiled all the same. gatsby-plugin-mdx stops the build for
  a `?__contentFilePath=` page of such a file, and serves other such files uncompiled.
