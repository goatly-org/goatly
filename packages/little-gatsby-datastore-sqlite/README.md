# little-gatsby-datastore-sqlite

A disk-backed, lazy node datastore for [little-gatsby](../little-gatsby). It is meant for sites with
100k+ pages, where keeping every node in memory (the default) gets expensive.

```ts
// gatsby-config.ts
import { sqliteDataStore } from "little-gatsby-datastore-sqlite"

export default {
  datastore: sqliteDataStore(),
}
```

- Nodes live in a SQLite database at `.cache/data/nodes.sqlite`. It uses the runtime's built-in SQLite (`node:sqlite` on
  Node.js ≥ 22.18, `bun:sqlite` on Bun), so there are no native dependencies.
- Only recently used nodes stay deserialized in memory (an LRU of `cacheSize` nodes, default 10,000).
  A small type index keeps `countNodes()`, `getTypes()` and node ids per type cheap.
- Query workers open the same database read-only instead of loading a copy of all nodes. The build
  starts query workers based on the available memory, so large sites keep their parallelism.
- little-gatsby's query engine works on node ids with this store. Indexes, filter/sort values and list
  results hold ids or small projections, paginated connections load only the returned page, and
  long lists are resolved node by node.

Options: `file` (database path), `cacheSize` (deserialized nodes per thread), `sqliteCacheMb` (SQLite
page cache per connection, default 64).

Plugins that call `getNodes()` / `getNodesByType()` still get complete arrays: that loads all those
nodes at once, as with any store.
