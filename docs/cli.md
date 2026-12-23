# Command line and environment variables

## Commands

```
gatsby develop  [-H host] [-p port]     # dev server with SSR + HMR, GraphiQL at /___graphql
gatsby build    [--prefix-paths]        # static build into public/
gatsby serve    [-p port]               # serve public/ (client-only routes + 404 pages)
gatsby clean                            # delete .cache and public
gatsby info     [--json]                # environment report for bug reports
gatsby --version
```

`gatsby info` prints the goatly, runtime and OS versions, memory and the heap limit (and where
it comes from), the site's gatsby-* files, the size of `.cache` and `public`,
the installed versions of React, Vite, TypeScript and the site's gatsby plugins next to the ranges in
`package.json`, and the `GOATLY_*`, `NODE_ENV`, `CI`, `NODE_OPTIONS`, `BUN_OPTIONS` and `BUN_JSC_*`
settings, as well as the [Gatsby options goatly reads](#environment-variables) under either name. It
doesn't load gatsby-config, prints the home directory as `~` and leaves out the other `GATSBY_*`
variables (they often hold API keys), so the report can be
pasted into an issue. Unknown commands get a "did you mean" hint and unknown options a warning.

With Bun: `bun --bun gatsby build` (gatsby-config/gatsby-node are then loaded by Bun itself).

## Environment variables

goatly's own options are `GOATLY_*` variables (`GOATLY_WORKERS`, `GOATLY_HEAP_LIMIT`, …, described
where they apply). The environment variables of Gatsby that goatly supports have a `GOATLY_` name as
well, and their Gatsby name keeps working, so a site moved from Gatsby needs no changes:

| goatly                               | Gatsby                               | Effect                                                   |
| ------------------------------------ | ------------------------------------ | -------------------------------------------------------- |
| `GOATLY_ACTIVE_ENV`                  | `GATSBY_ACTIVE_ENV`                  | which `.env.<mode>` file is loaded (default: `NODE_ENV`) |
| `GOATLY_VERBOSE`                     | `GATSBY_VERBOSE`                     | verbose output, like `--verbose`                         |
| `GOATLY_CPU_COUNT`                   | `GATSBY_CPU_COUNT`                   | the CPUs a build counts its workers by (see below)       |
| `ENABLE_GOATLY_REFRESH_ENDPOINT`     | `ENABLE_GATSBY_REFRESH_ENDPOINT`     | `POST /__refresh` in develop re-sources the data         |
| `GOATLY_EXPERIMENTAL_ENABLE_REFRESH` | `GATSBY_EXPERIMENTAL_ENABLE_REFRESH` | the same                                                 |

`GOATLY_CPU_COUNT` is a number, `logical_cores` or `physical_cores`, as in Gatsby: a build
starts one worker thread less (at most 16). Without it the CPUs are those the process may run on,
within the CPU quota of its container.

When both names are set, the `GOATLY_` one wins. The mapping goes one way: goatly's own options are
not read under a `GATSBY_` name (`GATSBY_WORKERS` does nothing). As in Gatsby, `GATSBY_*` variables
are what browser code can read (`process.env.GATSBY_API_URL`).
