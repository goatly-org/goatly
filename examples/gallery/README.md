# Gallery example

A little-gatsby site with Gatsby's image plugins, installed from npm and unchanged:

| Plugin                       | Used for                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| `gatsby-source-filesystem`   | `File` nodes for `content/photos`                                                    |
| `gatsby-transformer-sharp`   | `childImageSharp { gatsbyImageData(...) }` on image files                            |
| `gatsby-plugin-sharp`        | resizing and AVIF/WebP/JPEG output (jobs), blurred and dominant color placeholders   |
| `gatsby-plugin-image`        | `GatsbyImage` (data from page queries) and `StaticImage` (processed from its props)  |
| `little-gatsby-plugin-image` | `StaticImage` on little-gatsby (stands in for gatsby-plugin-image's Babel transform) |

- `src/pages/index.tsx`: a grid of `GatsbyImage`s from a typed `graphql()` query and a `StaticImage`
- `src/pages/photos/{File.name}.tsx`: a page per photo (File System Route API), full width
- `src/pages/about.js`: a `StaticImage` in a `.js` file, with `transformOptions`

```bash
pnpm install   # sharp 0.32 (pinned by gatsby-plugin-sharp) downloads its libvips in its install script
pnpm build     # or: pnpm develop
pnpm serve
```

The photos in `content/photos` and `src/images/icon.png` are generated placeholder images.
