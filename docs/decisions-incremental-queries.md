# Decisions: incremental queries on referenced content

> The JS query engine this decision describes was replaced by the engine in Rust
> ([Architecture: the GraphQL engine in Rust](architecture-engine.md)), which keeps what it
> decided: views merged once per view set, slim nodes per type, one load per type.

The [large profile](benchmarks.md#bigger-pages-the-large-profile) of the API benchmark has posts
that reference authors, categories and related posts by node id with `@link`. Editing one post
re-runs 1,257 queries, and those incremental queries ran on the main thread at 130–150/s at first,
against 1,400–1,900/s for the 1,021 of the small profile. Changes this profile led to (median of 5
post-edit builds with delta sync, the query step: 8.0 s → about 1.1 s):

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

- the query engine merges what the resolvers of a view set read once, instead of for every query
  that filters on a linked field (each author and category page merged the dependencies of all
  20,000 posts);
- inline objects are only tracked when a resolver may look up root nodes (custom resolvers,
  `@fileByRelativePath`, `fromNode`), instead of walking every node read;
- stale-node checks skip the nodes of stateful source plugins without reading them (the
  logfile store keeps each node's owner in its index);
- one scan per node type: the first scan keeps slim copies of the nodes (without their
  top-level strings of 1 KB or more, within 128 MB per thread) and every filter/sort shape and
  value index of the type is built from them, instead of one scan of every whole node per shape
  (four per build here). Query workers keep their own;
- connections return copies of the slim nodes when the query reads none of their left-out
  fields (every selected field read as is or by `@link`/`@dateformat` of its own field), instead
  of decoding whole posts: createPages' `id` and `slug` of every post, the 20 posts of each list
  page. This also halves the peak memory of warm builds (about 1.1 GB → 500–600 MB).

What remains is the one scan per type (about 0.4 s) and the post pages, which read the body.
