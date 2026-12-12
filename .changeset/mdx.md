---
"goatly": minor
"@goatly/compat-mdx": minor
---

Add `@goatly/compat-mdx`, a replacement for gatsby-plugin-mdx 5 that compiles MDX with Vite: `Mdx` nodes, `?__contentFilePath=` templates, `gatsbyRemarkPlugins`, `mdxOptions` and `MDXProvider`. When it is installed, goatly loads it in place of `gatsby-plugin-mdx` wherever that is listed, with the same options (also in a theme's gatsby-config); otherwise it warns which package to install.
