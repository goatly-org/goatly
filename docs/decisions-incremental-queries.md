# Decision: incremental queries on referenced content

How goatly keeps an edit fast on a site whose content references other content.

**The problem.** The [large profile](benchmarks.md#bigger-pages-the-large-profile) of the API
benchmark has posts that reference authors, categories, and related posts by node id with `@link`.
Editing one post runs 1,257 queries again. They ran on the main thread at 130–150 per second at
first, against 1,400–1,900 per second for the 1,021 queries of the small profile.

**The result.** The query step of a build after an edit went from 8.0 s to about 1.1 s (median of 5
builds with delta sync). The peak memory of warm builds halved, from about 1.1 GB to 500–600 MB.

```mermaid
flowchart LR
  subgraph before [Before]
    direction TB
    W1["whole nodes"] --> S1["one scan per filter/sort shape<br/>(four per build here)"]
  end
  subgraph after [After]
    direction TB
    W2["whole nodes"] --> S2["one scan per node type"]
    S2 --> SL["slim copies<br/>(no top-level strings of 1 KB or more,<br/>within 128 MB per thread)"]
    SL --> SH["filter/sort shapes"]
    SL --> VI["value indexes"]
    SL --> CR["connection results that read<br/>none of the left-out fields"]
  end
```

## What changed

1. **One scan per node type.** The first scan of a type keeps slim copies of its nodes: without
   their top-level strings of 1 KB or more, and within 128 MB per thread. Every filter and sort
   shape and every value index of the type is built from them. Before, each shape scanned every
   whole node (four times per build here). Query workers keep their own copies.
2. **Connections return copies of the slim nodes** when the query reads none of their left-out
   fields, i.e. when every selected field is read as is, or by `@link` or `@dateformat` of its own
   field. Before, whole posts were decoded for the `id` and `slug` of every post in `createPages`,
   and for the 20 posts of each list page. This is also what halves the peak memory.
3. **Dependencies are merged once.** The query engine merges what the resolvers of a view read once,
   instead of for every query that filters on a linked field. Before, each author and category page
   merged the dependencies of all 20,000 posts.
4. **Inline objects are tracked only when a resolver may look up root nodes** (custom resolvers,
   `@fileByRelativePath`, `fromNode`), instead of walking every node that is read. Later this was
   narrowed to the nodes that a lookup can concern, see [The cost of garbage
   collection](architecture-memory.md#1-inline-objects-are-tracked-only-when-a-lookup-can-concern-them).
5. **Stale-node checks skip the nodes of stateful source plugins** without reading them, because the
   logfile store keeps each node's owner in its index.

## What remains

The one scan per type (about 0.4 s), and the post pages, which read the body.
