# @goatly/adapter-vercel

An [adapter](../../docs/adapters.md) that sets up a [goatly](../goatly) site on
[Vercel](https://vercel.com).

```bash
npm install @goatly/adapter-vercel
```

On Vercel, the build picks it up from your dependencies. To use it in other builds, too, e.g. for
`vercel deploy --prebuilt`, add it to `gatsby-config`:

```ts
// gatsby-config.ts
import vercel from "@goatly/adapter-vercel"

export default {
  adapter: vercel(),
}
```

## Do you need it?

Vercel detects a site that has [goatly installed as
`gatsby`](../../docs/installation.md#install-goatly-as-gatsby), and uses its preset for Gatsby:

|                                            | Without the adapter | With it                   |
| ------------------------------------------ | ------------------- | ------------------------- |
| Build command and output directory         | Yes                 | Yes                       |
| `.cache` and `public` kept between builds  | Yes                 | Yes                       |
| Long-term caching of bundles and `static/` | Yes                 | Yes                       |
| `/404.html` for unknown URLs               | Yes                 | Yes                       |
| 404 pages of sections (`notFoundPages`)    | No                  | Yes                       |
| `createRedirect`                           | In the browser only | Yes                       |
| Client-only routes (`matchPath`)           | With status 404     | With status 200           |
| `headers` of `gatsby-config`               | No                  | Yes, and Gatsby's default |
| One URL per page, as `trailingSlash` says  | No                  | Yes, with status 308      |
| Sites with `pathPrefix` (`--prefix-paths`) | No                  | Yes                       |

If goatly is installed [under its own
name](../../docs/installation.md#install-goatly-under-its-own-name), Vercel doesn't detect it. Choose
the preset in `vercel.json`. Without it, Vercel keeps only `node_modules` between builds:

```json
{ "framework": "gatsby", "buildCommand": "goatly build" }
```

## Things to know

- **Default headers.** As with Gatsby's adapters, all files get `x-frame-options: DENY`,
  `x-content-type-options: nosniff`, `referrer-policy: same-origin`, and `x-xss-protection`. A rule
  for `/*` in `headers` replaces them.
- **`vercel.json` still works.** Its headers win over those of the adapter, and its redirects come
  first.
- **2,048 routes.** Vercel's limit for a deployment on the Hobby and Pro plans. Every redirect, header
  rule, and client-only route is one. The build warns above that. For more redirects, use Vercel's
  [bulk redirects](https://vercel.com/docs/routing/redirects/bulk-redirects).
- **Redirects with `conditions`** (by country or language, for Netlify) are left out, with a warning.
  `ignoreCase`, `statusCode`, and `force` work. With `statusCode: 200`, `toPath` is served without a
  redirect.
- **Output.** The adapter writes `.vercel/output`
  ([Build Output API](https://vercel.com/docs/build-output-api)), with hard links to the files in
  `public/`. Add `.vercel` to `.gitignore`.
