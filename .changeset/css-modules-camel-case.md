---
"goatly": minor
---

**Breaking:** CSS Modules export their class names camelCased, as in Gatsby 5: `.copy-wrapper` is `copyWrapper`. `import { copyWrapper } from "./button.module.css"` now builds (it failed with a missing export), and `styles["copy-wrapper"]` is now undefined. Underscores stay (`.snake_case` is `snake_case`). To keep the names as they are as well, set `vite: { css: { modules: { localsConvention: "dashes" } } }` in gatsby-config.
