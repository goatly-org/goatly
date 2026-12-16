---
"goatly": patch
---

In develop, when Node can't load a dependency that only a bundler accepts (an ES module with extensionless imports, a `require()` of CSS), the error now names the package and the `vite.ssr.noExternal` setting that bundles it, as the build does.
