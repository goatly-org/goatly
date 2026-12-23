# Logging (pluggable reporter)

All output of goatly and its plugins goes through Gatsby's `reporter` API. Its output is
pluggable: every call becomes a log entry (`level`, `text`, structured `error` details) or an
activity event (start/update/end with status, progress and elapsed time) for one or more transports.

```ts
// gatsby-config.ts
import winston from "winston"
import { loggerTransport, jsonTransport, consoleTransport } from "gatsby/reporter"

const logger = winston.createLogger({
  transports: [new winston.transports.File({ filename: "build.log" })],
})

export default {
  reporter: [consoleTransport(), loggerTransport(logger)], // console output + a log file
}
```

- `consoleTransport()` prints Gatsby-style output and is the default. `jsonTransport()` writes one JSON
  object per line, for CI and log shippers.
- `loggerTransport(logger)` works with winston, pino, bunyan, consola, `console` or anything with
  `error`/`warn`/`info`/`debug` methods. It detects whether the logger takes the message first
  (winston, consola) or a metadata object first (pino, bunyan), or you set `style`.
- A transport is an object with `log(entry)` and optionally `activityStart/activityUpdate/activityEnd`
  and `flush()`, which runs before the process exits.
- You can also set transports with `build({ reporter })` / `develop({ reporter })`, with
  `GOATLY_REPORTER=./my-reporter.mjs` (a module whose default export is the transport(s)), or
  with `reporter.setTransports()`. These take precedence over gatsby-config, which only takes effect
  after the config is loaded.
- Query and render worker threads forward their output to the main thread's transports.
- Steps that run for more than 5 seconds log a progress line, at first every 5 seconds, then less
  often (at least once a minute):
  `info run page queries and build static HTML - running for 10s - 5300/8422 62% - 3 workers, 5300/8422 queries`
- With parallel query running, page queries and HTML rendering are one pipelined step. Below its line
  the build prints its parts as a timeline: worker start-up, page queries, waiting for the bundles
  (if the queries finished first) and HTML. HTML rendering starts as soon as the bundles exist,
  usually while queries still run, so its bar overlaps the queries' bar:

  ```
  success run page queries and build static HTML - 602.000s - 8422/8422 14/s - 3 workers, 8422 queries
          ├─ █------------------- persist data for the query workers - 0.400s (0%)
          ├─ -█------------------ start query workers - 1.600s (0%) - 3 workers
          ├─ --██████████████████ run page queries - 598.000s (99%) - 8422 queries, 14/s, workers busy 1650.000s in total
          └─ -------█████████████ build static HTML for pages - 402.000s (67%) - 8422 pages, 21/s, 400.000s alongside the queries, 2.000s after them, workers busy 310.000s in total
  ```
