# @goatly/source-filesystem

## 0.6.0

### Minor Changes

- [#290](https://github.com/goatly-org/goatly/pull/290) [`314c641`](https://github.com/goatly-org/goatly/commit/314c64139f61a0bba18291c7fec593f3c2340a76) Thanks [@Pyrax](https://github.com/Pyrax)! - Remove `typesVersions` from `goatly` and `@goatly/source-filesystem`. TypeScript 7 removed `moduleResolution: "node10"` (also called `"node"`), and only that setting read `typesVersions`. A site that still uses `"node10"` or `"node"` (the TypeScript 5 default for `module: "commonjs"`) no longer gets types for subpaths such as `gatsby/graphql` or `gatsby/node`. Set `"moduleResolution": "bundler"` (with `"module": "preserve"` or `"esnext"`) or `"node16"` in the site's `tsconfig.json`.

### Patch Changes

- [#285](https://github.com/goatly-org/goatly/pull/285) [`a9a9893`](https://github.com/goatly-org/goatly/commit/a9a989309c7553b92ba29119eda3d7dadd7fc12e) Thanks [@Pyrax](https://github.com/Pyrax)! - Watch the files in develop with chokidar 6 (a rewrite with a native recursive `fs.watch` backend on macOS and Windows).

- [#291](https://github.com/goatly-org/goatly/pull/291) [`f98e08f`](https://github.com/goatly-org/goatly/commit/f98e08fe7a6d94cc70cb387487d697ed205cb9e1) Thanks [@Pyrax](https://github.com/Pyrax)! - Update file-type to 22, which detects more file types (such as Apple iWork files, `.iso`, CAF and cpio) and fixes some detections (UTF-16 text as MP3, OOXML files as ZIP).

- [#307](https://github.com/goatly-org/goatly/pull/307) [`5dc2a5c`](https://github.com/goatly-org/goatly/commit/5dc2a5c245fded9cba5de938321d6b57b509079d) Thanks [@Pyrax](https://github.com/Pyrax)! - Match URL paths, layout names and the opening line of frontmatter in linear time, so that a very long run of slashes or spaces no longer slows them down.

## 0.5.0

No changes in this release.

## 0.4.0

### Patch Changes

- [#222](https://github.com/goatly-org/goatly/pull/222) [`d464553`](https://github.com/goatly-org/goatly/commit/d4645535a33134fb357062da37a2aa2127e62b74) Thanks [@Pyrax](https://github.com/Pyrax)! - Publish `@goatly/source-filesystem` to npm: gatsby-source-filesystem for goatly, with the same `File` and `Directory` nodes, options and helpers (`createFilePath`, `createRemoteFileNode`, `createFileNodeFromBuffer`, `createFileNode`, `loadNodeContent`), and 14 packages installed instead of 107. It runs under gatsby-source-filesystem's name, so File nodes that other plugins create with gatsby-source-filesystem's helpers share its `File` type, and plugins that require gatsby-source-filesystem get its modules. Install it instead of gatsby-source-filesystem, or under that name to keep `resolve: "gatsby-source-filesystem"` and its imports.
