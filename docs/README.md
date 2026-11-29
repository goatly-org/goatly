# little-gatsby docs

Guides that go deeper than the package READMEs.

- [DevTools: the Datastore panel and the offline CLI](devtools.md): look at the node datastore while
  `gatsby develop` runs, or at a `.cache` saved by another build (e.g. staging).

Architecture:

- [The build pipeline](architecture-build-pipeline.md): the lifecycle of bootstrap, build and
  develop, how page queries, bundles and HTML overlap, incremental builds and why builds are fast.
- [Page queries in WebAssembly](architecture-wasm-data.md): why and how page queries run in
  `lg-data.wasm` (little-gatsby-wasm), what falls back to JS, and the debugging switches.
- [Memory and the worker pool](architecture-memory.md): heap limits, the adaptive pool of query
  workers, bounded caches, out-of-memory retries, Bun, and the settings.
- [The logfile datastore](architecture-logfile-datastore.md): how the default store encodes, reads,
  indexes, persists and compacts nodes.
- [The partitioned cache layout](architecture-cache-layout.md): what `cacheLayout: "partitioned"`
  changes in the node datastore, the plugin cache and the build state.

Decisions:

- [Writing the pages](decisions-writing-pages.md): synchronous writes, files overwritten in place,
  and the alternatives that were measured.
- [Incremental queries on referenced content](decisions-incremental-queries.md): the query engine
  changes the large benchmark profile led to.

Experiments:

- [Datastore engines](experiments-datastores.md): LMDB (removed), RocksDB, Turso, libSQL, LevelDB,
  fjall, libmdbx and DuckDB, measured and not packaged.
