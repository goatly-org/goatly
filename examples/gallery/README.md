# Gallery example

A little-gatsby site with Gatsby's most used plugins, installed from npm and unchanged:

| Plugin                     | Used for                                                                                  |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| `gatsby-source-filesystem` | `File` nodes for `content/photos`                                                         |
| `gatsby-transformer-sharp` | `childImageSharp { gatsbyImageData(...) }` on image files                                 |
| `gatsby-plugin-sharp`      | resizing and AVIF/WebP/JPEG/PNG output (jobs), blurred placeholders                       |
| `gatsby-plugin-image`      | `GatsbyImage` (data from the page query) and `StaticImage` (processed from its props)     |
| `gatsby-plugin-manifest`   | `manifest.webmanifest`, its icons, the favicon and the `theme-color`/`manifest` head tags |

```bash
pnpm install   # sharp 0.32 (pinned by gatsby-plugin-sharp) downloads its libvips in its install script
pnpm build     # or: pnpm develop
pnpm serve
```

The photos in `content/photos` and `src/images/icon.png` are generated placeholder images.
