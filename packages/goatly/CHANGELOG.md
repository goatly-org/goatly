# goatly

## 0.3.3

### Patch Changes

- [#223](https://github.com/goatly-org/goatly/pull/223) [`33dccc0`](https://github.com/goatly-org/goatly/commit/33dccc001ad9ca057616f603e9ce4fd2c06983fc) Thanks [@Pyrax](https://github.com/Pyrax)! - On a client-side navigation, restore the scroll position, scroll to the hash target and run `onRouteUpdate` once the new page has rendered, also with a renderer that renders it in a later pass than the root (such as Preact).

## 0.3.2

### Patch Changes

- [#219](https://github.com/goatly-org/goatly/pull/219) [`cdd2924`](https://github.com/goatly-org/goatly/commit/cdd29245009500d7e5841c63fa5f329f9efb90e2) Thanks [@Pyrax](https://github.com/Pyrax)! - Fix pages in `goatly develop` that kept showing old data when the site's data changed while they were still loading: the page now loads its data again once it starts listening for updates.
