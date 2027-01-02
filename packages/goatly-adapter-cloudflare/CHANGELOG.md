# @goatly/adapter-cloudflare

## 0.6.0

### Minor Changes

- [#301](https://github.com/goatly-org/goatly/pull/301) [`c0ec5cb`](https://github.com/goatly-org/goatly/commit/c0ec5cbceefe34b575140c738cf5bb6ed5a4972a) Thanks [@Pyrax](https://github.com/Pyrax)! - Add `@goatly/adapter-cloudflare`, an adapter for Cloudflare Workers and Pages: files with a hash in their name are cached for a year, and `headers`, `createRedirect`, and client-only routes (`matchPath`) work on Cloudflare. A build on Cloudflare uses it when it is installed.
