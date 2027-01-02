# @goatly/adapter-vercel

## 0.6.0

### Minor Changes

- [#300](https://github.com/goatly-org/goatly/pull/300) [`bb19c87`](https://github.com/goatly-org/goatly/commit/bb19c87fbd6f0b623629c331c6490804ba3c8454) Thanks [@Pyrax](https://github.com/Pyrax)! - Add `@goatly/adapter-vercel`, an adapter that sets up headers, redirects, client-only routes, and the 404 pages of sections on Vercel. A build on Vercel uses it when it is in the site's dependencies. Adapters also get `headerRules`: the `headers` of gatsby-config as written there, for hosts that limit the number of rules.
