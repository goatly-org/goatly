---
"goatly": minor
---

Translate the `loaders.null()` rules that `onCreateWebpackConfig` adds for the `build-html` and `develop-html` stages: the modules they match are empty during server rendering, as with webpack, so browser-only libraries no longer break the build.
