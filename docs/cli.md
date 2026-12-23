# Command line and environment variables

- [Commands](#commands)
- [`gatsby info`](#gatsby-info)
- [Environment variables](#environment-variables)

## Commands

The command is `gatsby` when goatly is [installed as
`gatsby`](installation.md#install-goatly-as-gatsby), else `goatly`.

| Command          | Options                                        | What it does                                                          |
| ---------------- | ---------------------------------------------- | --------------------------------------------------------------------- |
| `gatsby develop` | `--host`, `--port`, `--open`                   | Starts the dev server with SSR and HMR. GraphiQL is at `/___graphql`. |
| `gatsby build`   | `--prefix-paths`                               | Builds the static site into `public/`.                                |
| `gatsby serve`   | `--host`, `--port`, `--open`, `--prefix-paths` | Serves `public/`, with client-only routes and 404 pages.              |
| `gatsby clean`   |                                                | Deletes `.cache` and `public`.                                        |
| `gatsby info`    | `--json`                                       | Prints a report of the environment, for bug reports.                  |

| Option                | What it does                                              |
| --------------------- | --------------------------------------------------------- |
| `-H`, `--host <host>` | The host to listen on (default: `localhost`).             |
| `-p`, `--port <port>` | The port (default: 8000 for `develop`, 9000 for `serve`). |
| `-o`, `--open`        | Opens the site in the browser.                            |
| `--prefix-paths`      | Uses the `pathPrefix` and `assetPrefix` of gatsby-config. |
| `--json`              | Prints `gatsby info` as JSON.                             |
| `--verbose`           | Prints more output.                                       |
| `-h`, `--help`        | Prints the help.                                          |
| `-v`, `--version`     | Prints goatly's version.                                  |

Unknown commands get a "did you mean" hint, and unknown options a warning.

With Bun, run `bun --bun gatsby build`. Bun then loads gatsby-config and gatsby-node itself.

## `gatsby info`

The report lists:

- the versions of goatly, the runtime, and the OS
- memory, and the heap limit with its source
- the site's gatsby-\* files, and the size of `.cache` and `public`
- the installed versions of React, Vite, TypeScript, and the site's Gatsby plugins, next to the
  ranges in `package.json`
- the settings `GOATLY_*`, `NODE_ENV`, `CI`, `NODE_OPTIONS`, `BUN_OPTIONS`, and `BUN_JSC_*`, and the
  [Gatsby options goatly reads](#environment-variables) under either name

You can paste it into an issue. It doesn't load gatsby-config, prints the home directory as `~`, and
leaves out the other `GATSBY_*` variables, which often hold API keys.

## Environment variables

goatly's own options are `GOATLY_*` variables, e.g. `GOATLY_WORKERS` and `GOATLY_HEAP_LIMIT`. They
are described where they apply, most of them in [Memory and the worker
pool](architecture-memory.md#settings).

The environment variables of Gatsby that goatly supports keep their name, so a site needs no
changes. They have a `GOATLY_` name as well:

| goatly                               | Gatsby                               | Effect                                                       |
| ------------------------------------ | ------------------------------------ | ------------------------------------------------------------ |
| `GOATLY_ACTIVE_ENV`                  | `GATSBY_ACTIVE_ENV`                  | The `.env.<mode>` file that is loaded (default: `NODE_ENV`). |
| `GOATLY_VERBOSE`                     | `GATSBY_VERBOSE`                     | More output, like `--verbose`.                               |
| `GOATLY_CPU_COUNT`                   | `GATSBY_CPU_COUNT`                   | The CPUs that a build counts its workers by (see below).     |
| `ENABLE_GOATLY_REFRESH_ENDPOINT`     | `ENABLE_GATSBY_REFRESH_ENDPOINT`     | `POST /__refresh` in develop sources the data again.         |
| `GOATLY_EXPERIMENTAL_ENABLE_REFRESH` | `GATSBY_EXPERIMENTAL_ENABLE_REFRESH` | The same.                                                    |

- When both names are set, the `GOATLY_` one wins.
- goatly's own options are not read under a `GATSBY_` name (`GATSBY_WORKERS` does nothing).
- As in Gatsby, browser code can read `GATSBY_*` variables (`process.env.GATSBY_API_URL`).

`GOATLY_CPU_COUNT` is a number, `logical_cores`, or `physical_cores`, as in Gatsby. A build starts
one worker thread less, and at most 16. Without the variable, the CPUs are those the process may run
on, within the CPU quota of its container.
