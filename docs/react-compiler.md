# React Compiler

[React Compiler](https://react.dev/learn/react-compiler) memoizes components at build time. goatly
runs it without Babel, with Oxc's port to Rust. This is experimental.

- [Turn it on](#turn-it-on)
- [Options](#options)
- [Move from the Babel plugin](#move-from-the-babel-plugin)
- [Good to know](#good-to-know)

## Turn it on

1. Install [`oxc-transform-react`](https://www.npmjs.com/package/oxc-transform-react). On React 18,
   also install `react-compiler-runtime`.

   ```bash
   npm install -D oxc-transform-react
   ```

2. Turn it on in gatsby-config:

   ```ts
   // gatsby-config.ts
   const config: GatsbyConfig = {
     reactCompiler: true,
   }
   ```

To see first which components it would skip, use `reactCompiler: { outputMode: "lint" }`. It leaves
the code unchanged and only prints diagnostics.

## Options

`reactCompiler` can be an object with React Compiler's options:

```ts
reactCompiler: { compilationMode: "annotation", panicThreshold: "critical_errors" },
```

| Option              | Default                      | What it does                                                                                                                                                                                                               |
| ------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sources`           | all files but `node_modules` | The files to compile: substrings of their path, or a function.                                                                                                                                                             |
| `target`            | the installed React          | `"18"` imports `react-compiler-runtime`. With another `renderer`, such as Redact, the default is `"19"`: it provides `react/compiler-runtime`.                                                                             |
| `outputMode`        | `"client"`                   | `"client"` uses the compiled output in the browser and in the SSR bundle. `"ssr"` gives the SSR bundle React Compiler's server output, without memoization, event handlers, and effects. `"lint"` only prints diagnostics. |
| `reportDiagnostics` | only in lint mode            | Prints rule violations and skipped components, once per file and change, with a code frame.                                                                                                                                |
| `panicThreshold`    | `"none"`                     | `"critical_errors"` and `"all_errors"` make diagnostics fail the build.                                                                                                                                                    |

By default the site's sources (also JSX in `.js` files) and linked workspace packages are compiled,
but not Gatsby themes and plugins from npm. To compile a theme, too:

```ts
sources: (file) => !file.includes("/node_modules/") || file.includes("/gatsby-theme-"),
```

## Move from the Babel plugin

A site with `babel-plugin-react-compiler` in its `.babelrc` or `babel.config.*`, or with a plugin
that registers it with `setBabelPlugin`, needs no option. Its options are used. Options that the
port has no equivalent for (`logger`, and `environment` settings that are functions) are ignored
with a warning. `reactCompiler: false` turns it off in any case.

## Good to know

- **Fast Refresh** works with compiled components in develop: edits show, and state is kept.
- **Build time:** a production build compiles each file once, for the browser and the SSR bundle.
  With source maps (Vite's `build.sourcemap`) or `outputMode: "ssr"`, it compiles each file twice.
- **TypeScript:** Oxc's port removes the types of compiled files, without the settings of your
  tsconfig. Files that React Compiler doesn't change are left to Vite.
