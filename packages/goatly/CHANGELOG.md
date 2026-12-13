# goatly

## 0.4.0

### Minor Changes

- [#232](https://github.com/goatly-org/goatly/pull/232) [`62e999f`](https://github.com/goatly-org/goatly/commit/62e999f65d285b5989a169e8d6055bdd1b22fd1c) Thanks [@Pyrax](https://github.com/Pyrax)! - `goatly develop` shows more errors in the browser's error overlay, with their place in the source and a code frame: uncaught errors in the browser (a component that throws no longer leaves only a blank page), pages that failed to render on the server, and errors in the site's queries, until they are fixed. Further errors are listed below the first, with links to their places. As in Gatsby, a page component whose query has an error keeps its last good query meanwhile, so its pages keep their data. The stack traces of server-rendering errors in the terminal point to the right line again on Node.

- [#222](https://github.com/goatly-org/goatly/pull/222) [`d464553`](https://github.com/goatly-org/goatly/commit/d4645535a33134fb357062da37a2aa2127e62b74) Thanks [@Pyrax](https://github.com/Pyrax)! - A plugin can run as a Gatsby plugin: with `"goatly": { "runsAs": "gatsby-source-filesystem" }` in its `package.json`, goatly registers it under the Gatsby plugin's name, so its nodes get that plugin's owner and ids, and node types that other plugins create under that name (such as File nodes from `createRemoteFileNode`) are shared with it. goatly stops a build that lists both the Gatsby plugin and a plugin that runs as it (or two plugins that run as it), which would overwrite each other's nodes.

- [#159](https://github.com/goatly-org/goatly/pull/159) [`4ab7a01`](https://github.com/goatly-org/goatly/commit/4ab7a01fc759ee33a780305e4c165661546998e6) Thanks [@Pyrax](https://github.com/Pyrax)! - Support source plugins that use gatsby-plugin-utils' `RemoteFile` polyfill or keep sync state with `setPluginStatus`, tested with gatsby-source-contentful 8. goatly no longer reports the Image CDN feature it doesn't have, so these plugins define the `RemoteFile` type themselves and process `resize`, `gatsbyImage` and `publicUrl` locally: `createJobV2` now runs the gatsby-worker in the plugin directory a job names. What plugins set with `setPluginStatus` is kept between builds, so cached builds sync incrementally and remove deleted content. New shims for Gatsby's internal `gatsby/dist/datastore` and `gatsby/dist/utils/get-cache` modules.

- [#233](https://github.com/goatly-org/goatly/pull/233) [`f3eb1f2`](https://github.com/goatly-org/goatly/commit/f3eb1f29503eb07416da8639ab996e5b274c92f2) Thanks [@Pyrax](https://github.com/Pyrax)! - Plugins can replace other packages for the plugins that require them: a plugin lists them in its package.json (`"goatly": { "replaces": { … } }`), and while it is in gatsby-config, a `require` of a replaced package in Node loads the plugin's module instead, and the replaced package counts as configured for plugins that check for it. `@goatly/image` uses it for gatsby-plugin-sharp, gatsby-plugin-sharp/plugin-options, gatsby-plugin-image and gatsby-plugin-image/graphql-utils, so gatsby-remark-images and gatsby-source-contentful work with it unchanged. `@goatly/image/sharp` adds `stats` (gatsby-remark-images' `disableBgImageOnAlpha`), and `@goatly/image/sharp/plugin-options` is new.

- [#224](https://github.com/goatly-org/goatly/pull/224) [`5d90624`](https://github.com/goatly-org/goatly/commit/5d90624b83ceebcbed41ef2a4b6d9095022156ff) Thanks [@Pyrax](https://github.com/Pyrax)! - Run `onRouteUpdate` when Gatsby does: in the commit of the new page, after the page's layout effects and before its effects (`useEffect`), from inside `wrapRootElement`. It ran after the page's effects before. The scroll position is restored just before it, as before; `onInitialClientRender` still runs after the first page's effects. With a `wrapRootElement` that renders its children later (such as a `PersistGate`), the first page's `onRouteUpdate` now waits for them, as in Gatsby.

- [#241](https://github.com/goatly-org/goatly/pull/241) [`2cd54cc`](https://github.com/goatly-org/goatly/commit/2cd54cc5799ba897c005f4a2ab2f92f62cb7084c) Thanks [@Pyrax](https://github.com/Pyrax)! - **Breaking:** collection routes (`src/pages/{Post.title}.tsx`) now slugify their values with `@sindresorhus/slugify` 4.x instead of 1.x (Gatsby's). Some pages get new URLs: contractions (`dont-panic`, not `don-t-panic`), acronyms with a plural "s" (`rest-apis`, not `rest-ap-is`), some Cyrillic letters, and currency signs such as `€` (`e100-deals`, not `100-deals`). Links from `gatsbyPath` follow. The build warns about each page whose URL changed, with its old and new URL, unless the old URL has a page or a redirect, and lists the pages whose values have letters or signs that may have changed their URL. See "Collection route URLs" in the README.

### Patch Changes

- [#222](https://github.com/goatly-org/goatly/pull/222) [`d464553`](https://github.com/goatly-org/goatly/commit/d4645535a33134fb357062da37a2aa2127e62b74) Thanks [@Pyrax](https://github.com/Pyrax)! - Set `gatsby_executing_command` when goatly is started through its API too, as its CLI does: plugins read it, such as gatsby-source-filesystem, which watches its files in `develop`.

- [#235](https://github.com/goatly-org/goatly/pull/235) [`a62b257`](https://github.com/goatly-org/goatly/commit/a62b257594a90e46e602b08ae2780b12185a6742) Thanks [@Pyrax](https://github.com/Pyrax)! - Require Vite 8.4.2 or newer.

- [#231](https://github.com/goatly-org/goatly/pull/231) [`681d967`](https://github.com/goatly-org/goatly/commit/681d967c3efd012ba79b82e55aa88fc7e0255542) Thanks [@Pyrax](https://github.com/Pyrax)! - With a `wrapRootElement` that renders its children later (such as redux-persist's `PersistGate`), the first page now scrolls to its hash target, or back to its saved position after a reload, once it is rendered, like Gatsby. Before, the scroll ran before the page was there, so the page stayed at the top.

- [#238](https://github.com/goatly-org/goatly/pull/238) [`78dca2d`](https://github.com/goatly-org/goatly/commit/78dca2d99a20a14245e7a99750a8a0e19be49ab7) Thanks [@Pyrax](https://github.com/Pyrax)! - Drop the `node-object-hash` dependency: goatly now writes the string it hashes for content digests itself. Digests stay the same as Gatsby's.

- [#244](https://github.com/goatly-org/goatly/pull/244) [`617f737`](https://github.com/goatly-org/goatly/commit/617f737c2b69c1080aee21cecdedf99c60144953) Thanks [@Pyrax](https://github.com/Pyrax)! - Speed up cold builds of large sites: the main thread creates the output directories of the pages it is about to hand out to the query workers, which no longer contend for the lock of the directory their pages share.

- [#230](https://github.com/goatly-org/goatly/pull/230) [`e065030`](https://github.com/goatly-org/goatly/commit/e065030f1e80318d93cf80489e536f2251494473) Thanks [@Pyrax](https://github.com/Pyrax)! - Handle links to a fragment of the page (`<a href="#section">`) like Gatsby: they now run `onRouteUpdate` and `shouldUpdateScroll`, and back and forward restore the position of each entry. Before, on the first page of a visit nothing ran and back stayed at the fragment. A navigation within the same page (also `navigate("#section")`) no longer moves the focus to the page container either, so skip links keep the focus where the browser puts it.

- [#227](https://github.com/goatly-org/goatly/pull/227) [`b8785bc`](https://github.com/goatly-org/goatly/commit/b8785bc1ef8feb9fcc84359da8830ac8ef479c5e) Thanks [@Pyrax](https://github.com/Pyrax)! - Render the page of the current URL after fast back/forward navigations: when the page of an earlier location loaded after the current one's (back to a page that was not loaded yet, then forward again), it replaced the current page, and `onRouteUpdate` and `shouldUpdateScroll` got the wrong previous location.

- [#153](https://github.com/goatly-org/goatly/pull/153) [`dabdd9f`](https://github.com/goatly-org/goatly/commit/dabdd9f34c4e3ae5ac2684f6de03d23e75ee061b) Thanks [@Pyrax](https://github.com/Pyrax)! - Render the new page when a plugin navigates before the app has finished hydrating, such as gatsby-plugin-catch-links handling a click right after the page loads. Until now the URL changed but the page did not.

- [#222](https://github.com/goatly-org/goatly/pull/222) [`d464553`](https://github.com/goatly-org/goatly/commit/d4645535a33134fb357062da37a2aa2127e62b74) Thanks [@Pyrax](https://github.com/Pyrax)! - A package that a plugin replaces (`goatly.replaces`) is now replaced for `require.resolve` too, and on Bun for `import`. goatly warns when a module loads a replaced package's own code anyway (by its path, say), which then runs next to its replacement.

- [#239](https://github.com/goatly-org/goatly/pull/239) [`a8246ca`](https://github.com/goatly-org/goatly/commit/a8246caa675b249ce2f8ae1f06304349543d846c) Thanks [@Pyrax](https://github.com/Pyrax)! - `gatsby/utils` has type declarations (`createContentDigest`, `createNodeId`, `slash`), and the subpaths `gatsby/graphql`, `gatsby/node`, `gatsby/reporter`, `gatsby/router` and `gatsby/utils` get their types in TypeScript 5 projects with `moduleResolution: "node"`, which is also the default for `module: "commonjs"`.

## 0.3.3

### Patch Changes

- [#223](https://github.com/goatly-org/goatly/pull/223) [`33dccc0`](https://github.com/goatly-org/goatly/commit/33dccc001ad9ca057616f603e9ce4fd2c06983fc) Thanks [@Pyrax](https://github.com/Pyrax)! - On a client-side navigation, restore the scroll position, scroll to the hash target and run `onRouteUpdate` once the new page has rendered, also with a renderer that renders it in a later pass than the root (such as Preact).

## 0.3.2

### Patch Changes

- [#219](https://github.com/goatly-org/goatly/pull/219) [`cdd2924`](https://github.com/goatly-org/goatly/commit/cdd29245009500d7e5841c63fa5f329f9efb90e2) Thanks [@Pyrax](https://github.com/Pyrax)! - Fix pages in `goatly develop` that kept showing old data when the site's data changed while they were still loading: the page now loads its data again once it starts listening for updates.
