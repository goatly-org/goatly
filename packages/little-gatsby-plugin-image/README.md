# little-gatsby-plugin-image

`StaticImage` of [gatsby-plugin-image](https://www.gatsbyjs.com/plugins/gatsby-plugin-image/) on
[little-gatsby](../../README.md).

gatsby-plugin-image gives each `<StaticImage>` its image data with a Babel plugin
(`babel-plugin-parse-static-images`), and little-gatsby runs no Babel. This plugin adds a Vite
transform that does the same: it injects the image data that gatsby-plugin-image's own
`preprocessSource` generated, using the plugin's own parser and hashing, so the two agree. It is a
package of its own so that little-gatsby's core doesn't carry it for sites without images.

`GatsbyImage` with data from GraphQL (`gatsbyImageData` of gatsby-transformer-sharp or a CMS) works
without it.

## Setup

```bash
npm install gatsby-plugin-image gatsby-plugin-sharp gatsby-transformer-sharp little-gatsby-plugin-image
```

```ts
// gatsby-config.ts
export default {
  plugins: [
    "gatsby-plugin-image",
    "little-gatsby-plugin-image",
    "gatsby-plugin-sharp",
    "gatsby-transformer-sharp",
  ],
}
```

gatsby-plugin-image stays the one from npm, unchanged: import `StaticImage` and `GatsbyImage` from
`gatsby-plugin-image` as before. Without this plugin, a build that uses gatsby-plugin-image prints a
warning and every `StaticImage` renders nothing.

## What it supports

- `StaticImage` in `.js`, `.jsx` and `.tsx` files, also outside `src/` (gatsby-browser and gatsby-ssr
  files of plugins, gatsby themes), with an aliased import (`StaticImage as Img`) or a namespace
  import (`<GI.StaticImage />`).
- Props from constants in the same file, like Babel's evaluation. Props whose value isn't known at
  build time are reported as by Gatsby (error 95314), and the component shows the error.
- In `gatsby develop`, a changed `StaticImage` or a changed source image gets its new images on the
  next hot update.

It uses little-gatsby's `onCreateViteConfig` Node API with its `isSourceFile` and `preprocessSource`
helpers, so it only works with little-gatsby.
