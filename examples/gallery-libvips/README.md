# Gallery example (libvips)

The [gallery example](../gallery) with [`@goatly/image`](../../packages/goatly-image) in place of
`gatsby-plugin-image`, `gatsby-plugin-sharp` and `gatsby-transformer-sharp`: the same pages and
queries, with images processed by libvips (a Rust addon) instead of sharp.

- `src/pages/index.tsx`: a grid of `GatsbyImage`s from a typed `graphql()` query and a `StaticImage`
- `src/pages/photos/{File.name}.tsx`: a page per photo (File System Route API), full width
- `src/pages/about.js`: a `StaticImage` in a `.js` file, imported from `gatsby-plugin-image`
- `src/pages/legacy.tsx`: gatsby-transformer-sharp's `fixed`, `fluid`, `resize` and `original`

It needs libvips and the addon (see the package's README):

```bash
pnpm install
pnpm --filter @goatly/image build:native
pnpm build     # or: pnpm develop
pnpm serve
```
