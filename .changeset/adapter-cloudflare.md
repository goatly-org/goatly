---
"goatly": minor
"@goatly/adapter-cloudflare": minor
---

Add `@goatly/adapter-cloudflare`, an adapter for Cloudflare Workers and Pages: files with a hash in their name are cached for a year, and `headers`, `createRedirect`, and client-only routes (`matchPath`) work on Cloudflare. A build on Cloudflare uses it when it is installed. Adapters also get `headerRules`, the `headers` of gatsby-config as written.
