# React Compiler

[React Compiler](https://react.dev/learn/react-compiler) runs without Babel, with Oxc's Rust port of it
(experimental). Install [`oxc-transform-react`](https://www.npmjs.com/package/oxc-transform-react), and
on React 18 also `react-compiler-runtime`, then turn it on in gatsby-config:

```bash
npm install -D oxc-transform-react
```

```ts
// gatsby-config.ts
const config: GatsbyConfig = {
  reactCompiler: true, // or an object with React Compiler's options:
  // reactCompiler: { compilationMode: "annotation", panicThreshold: "critical_errors" },
}
```

A site that already uses `babel-plugin-react-compiler` in its `.babelrc` or `babel.config.*` (or a
plugin that registers it with `setBabelPlugin`) needs no option: its options are used, and options
the port has no equivalent for (`logger`, function-valued `environment` settings) are ignored with a
warning. `reactCompiler: false` turns it off in any case.

- **What is compiled**: the site's sources (also JSX in `.js` files) and linked workspace packages,
  but nothing in `node_modules` (React Compiler's default, as with the Babel plugin), so gatsby
  themes and npm plugins only with `sources`: substrings of the path (replacing the default), or a
  function, e.g. `sources: (file) => !file.includes("/node_modules/") || file.includes("/gatsby-theme-")`.
- **Target**: the installed React (`target: "18"` imports `react-compiler-runtime`); 19 with another
  `renderer` such as Redact, which provides `react/compiler-runtime`.
- **`outputMode`**: `"client"` (default) uses the compiled output in the browser and the SSR bundle.
  `"ssr"` gives the SSR bundle React Compiler's server output (no memoization, no event handlers or
  effects) and the browser the compiled one. `"lint"` leaves the code unchanged and only prints React
  Compiler's diagnostics: a way to find the components it would skip before turning it on.
- **Diagnostics** (rule violations, components React Compiler skipped) are printed with
  `reportDiagnostics: true` (on by default in lint mode), once per file and change, with a code
  frame. With `panicThreshold: "critical_errors"` or `"all_errors"`, they fail the build.
- **Fast Refresh** works with compiled components in `develop`: edits show and state is kept.
- **Build time**: a production build compiles each file once for both the browser and the SSR
  bundle; with source maps (Vite's `build.sourcemap`) or `outputMode: "ssr"`, once for each.
- Compiled files get their TypeScript removed by Oxc's port, not by Vite with the tsconfig's
  settings. Files React Compiler does not change are left to Vite.
