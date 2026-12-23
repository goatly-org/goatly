# Logging

All output of goatly and its plugins goes through Gatsby's `reporter` API. The `reporter` option
sets where it goes: to the console, to JSON for a log shipper, or to your own logger.

- [Transports](#transports)
- [Write a transport](#write-a-transport)
- [Set transports without gatsby-config](#set-transports-without-gatsby-config)
- [Progress of long steps](#progress-of-long-steps)

## Transports

```ts
// gatsby-config.ts
import winston from "winston"
import { loggerTransport, consoleTransport } from "gatsby/reporter"

const logger = winston.createLogger({
  transports: [new winston.transports.File({ filename: "build.log" })],
})

export default {
  reporter: [consoleTransport(), loggerTransport(logger)], // console output and a log file
}
```

| Transport                 | What it does                                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `consoleTransport()`      | Prints output like Gatsby's. The default.                                                                                 |
| `jsonTransport()`         | Writes one JSON object per line, for CI and log shippers.                                                                 |
| `loggerTransport(logger)` | Sends output to winston, pino, bunyan, consola, `console`, or anything with `error`, `warn`, `info`, and `debug` methods. |

`loggerTransport` detects whether the logger takes the message first (winston, consola) or a
metadata object first (pino, bunyan). You can set `style` instead.

## Write a transport

A transport is an object with these methods. Only `log` is required:

| Method                                           | When it is called                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------ |
| `log(entry)`                                     | For every message, with its `level`, `text`, and structured `error` details.   |
| `activityStart`, `activityUpdate`, `activityEnd` | For steps such as "run page queries", with status, progress, and elapsed time. |
| `flush()`                                        | Before the process exits.                                                      |

Query and render worker threads forward their output to the main thread's transports.

## Set transports without gatsby-config

These take precedence over gatsby-config, which only takes effect after the config is loaded:

- `GOATLY_REPORTER=./my-reporter.mjs`: a module whose default export is a transport or a list of
  them
- `build({ reporter })` and `develop({ reporter })`, when you run goatly from code
- `reporter.setTransports()`

## Progress of long steps

Steps that run for more than 5 seconds log a progress line, first every 5 seconds, then less often
(at least once a minute):

```
info run page queries and build static HTML - running for 10s - 5300/8422 62% - 3 workers, 5300/8422 queries
```

With parallel query running, page queries and HTML rendering are one step. Below its line, the build
prints a timeline of its parts. The bars of the queries and of the HTML overlap, because rendering
starts as soon as the bundles exist, usually while queries still run:

```
success run page queries and build static HTML - 602.000s - 8422/8422 14/s - 3 workers, 8422 queries
        ├─ █------------------- persist data for the query workers - 0.400s (0%)
        ├─ -█------------------ start query workers - 1.600s (0%) - 3 workers
        ├─ --██████████████████ run page queries - 598.000s (99%) - 8422 queries, 14/s, workers busy 1650.000s in total
        └─ -------█████████████ build static HTML for pages - 402.000s (67%) - 8422 pages, 21/s, 400.000s alongside the queries, 2.000s after them, workers busy 310.000s in total
```

If the queries finish first, the time they wait for the bundles is a part of its own.
