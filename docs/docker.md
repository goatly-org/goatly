# Incremental builds in Docker

How to keep `.cache` and `public` between Docker builds, and which `.cache` layout fits how the cache
travels. The option itself is [`cacheLayout`](../README.md#cachelayout-partitioned).

## Cache mounts

What an incremental build reads and rewrites of the node datastore, with the 305k nodes of a
100k-post build of the benchmark site and one changed node: the store is written once, then loaded
in a new process, one node is changed and the store is persisted. "Changed files" is the size of
the files that changed, which is what a new image layer (overlayfs copy-up) carries.

| Datastore         | On disk | Read at load | Written per incremental build | Changed files (layer diff) |
| ----------------- | ------: | -----------: | ----------------------------: | -------------------------: |
| logfile (default) |  510 MB |        25 MB |                        < 1 MB |                     485 MB |
| SQLite            |  591 MB |       321 MB |                        < 1 MB |                     591 MB |

With BuildKit cache mounts for `.cache` and `public` (`RUN --mount=type=cache,target=/app/.cache
--mount=type=cache,target=/app/public …`, copying `public` out of the mount in the same `RUN`) on a
builder that keeps them, the default logfile store fits best: an incremental build loads only its
25 MB index (then reads the records it needs) and usually writes only the changed records and an
index log entry (all live records and a new index when it compacts the file, and a new index when
the index log gets long), with no required native dependency and the lowest peak PSS. When the
cache has to travel to the next build, each store's single data file changes on every build, so
(almost) the whole store is transferred: 485 MB with the logfile store and 591 MB with SQLite, and
the plugin cache (`.cache/caches.sqlite`, about 1.9 GB with 100k posts before its values were
compressed, about half of that since) on top. The
[`"partitioned"` layout](#which-layout) below avoids that where the transfer works file by
file. Like Gatsby,
little-gatsby discards a `.cache` without `public` (it deletes the nodes and plugin caches): plugins
skip work on cache hits whose results are files in `public`, e.g. remark sub-plugins writing images
and linked files there, so with a mount for `.cache` alone every build is a cold one. A cache
mount's directory always exists, so little-gatsby treats an empty `public` like a missing one:
adding or pruning the `public` mount discards the `.cache` (one cold build).

## Which layout

How `.cache` gets to the next build decides which layout fits:

| How `.cache` travels                                                                                                               | Layout          | What is transferred                                         |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------------- | ----------------------------------------------------------- |
| BuildKit cache mounts (`.cache` and `public`) on a builder that keeps them                                                         | `"single"`      | nothing: the files stay on the builder                      |
| File-level sync: rsync, rclone, `aws s3 sync`, restic, borg                                                                        | `"partitioned"` | about what the build changed                                |
| Each build stacked on the previous image (`FROM <previous image>`, then `RUN gatsby build`)                                        | `"partitioned"` | each build's layer holds about what it changed              |
| `COPY --from=<previous image> /app/.cache`, a cache mount exported as an archive, `actions/cache`, `--cache-to type=registry\|gha` | either          | all of `.cache`: a copy, an archive or a layer of all of it |

BuildKit's registry and GitHub Actions caches (`--cache-to type=registry|gha`) reuse a layer only when
its inputs did not change, and the sources of a site do, so the layer of `gatsby build` is built
again each time, without the cache: they don't carry `.cache` to the next build in either layout.

Stacked images keep every file a build replaced in the layers below it: the image grows by each
build's layer and Docker allows about 125 layers. Squash it from time to time, e.g. every 50
builds or when the image gets twice as large as `.cache` and `public` (`du -sb .cache public`): build
from the base image again and copy `.cache` and `public` of the last image in one `COPY --from`.

What incremental builds of the benchmark site change in `.cache`, measured as image layers (each
build runs in an overlayfs mount stacked on the earlier builds, with
[`cache-diff.mjs`](../examples/benchmark/cache-diff.mjs) `--overlay`). A body edit appends to a post, a
title edit also changes the list and tag pages that show it:

| Per build, `.cache` layer                  | 3,000 posts: `"single"` | `"partitioned"` | 20,000 posts: `"single"` | `"partitioned"` |
| ------------------------------------------ | ----------------------: | --------------: | -----------------------: | --------------: |
| Nothing changed                            |                 57.1 MB |         0.03 MB |                   348 MB |         0.07 MB |
| One post's body edited (mean)              |                 57.1 MB |         0.14 MB |                   348 MB |         0.31 MB |
| One post's title edited (mean)             |                 57.1 MB |         0.17 MB |                   348 MB |         0.42 MB |
| Stack after a cold build and 11 / 7 builds |                  686 MB |           49 MB |                  2.78 GB |          320 MB |
| `.cache` after the last build              |                 57.8 MB |         47.9 MB |                   352 MB |          318 MB |

In the `"single"` layout every layer holds the whole `.cache`: SQLite opens `caches.sqlite` for
writing on every build, and overlayfs copies a file into the layer when it is opened for writing,
even if nothing is written to it. A file-level sync of the `"single"` layout transfers less (about 22
MB per edit at 3,000 posts), as it compares sizes and times. In the `"partitioned"` layout both are
the same. `node cache-diff.mjs [--posts N] [--edits N] [--edit post,title,tag,date] [--overlay]` in
`examples/benchmark` measures them (`--overlay`: Linux, as root). Build times were about the same in
both layouts.

What the layout changes in the node datastore, the plugin cache and the build state:
[Architecture: the partitioned cache layout](architecture-cache-layout.md).

The [SQLite datastore](../packages/little-gatsby-datastore-sqlite) keeps its nodes in one database file
in either layout: use the default logfile store with `"partitioned"`.
