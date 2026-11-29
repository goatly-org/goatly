# Incremental builds in Docker

little-gatsby lays out `.cache` for caches that travel between builds as container image layers or
are synced file by file: an incremental build writes what changed into new files and rewrites only
small manifests. Files of earlier builds are only read, and deleted when they are merged or
compacted. overlayfs copies a file into the new layer when it is opened for writing, even if nothing
is written to it, so a few large files that every build touches would put the whole `.cache` into
every layer.

## How `.cache` travels

How `.cache` gets to the next build decides what is transferred:

| How `.cache` travels                                                                                                               | What is transferred                                         |
| ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| BuildKit cache mounts (`.cache` and `public`) on a builder that keeps them                                                         | nothing: the files stay on the builder                      |
| File-level sync: rsync, rclone, `aws s3 sync`, restic, borg                                                                        | about what the build changed                                |
| Each build stacked on the previous image (`FROM <previous image>`, then `RUN gatsby build`)                                        | each build's layer holds about what it changed              |
| `COPY --from=<previous image> /app/.cache`, a cache mount exported as an archive, `actions/cache`, `--cache-to type=registry\|gha` | all of `.cache`: a copy, an archive or a layer of all of it |

## Cache mounts

With cache mounts, mount `.cache` and `public` (`RUN --mount=type=cache,target=/app/.cache
--mount=type=cache,target=/app/public …`, copying `public` out of the mount in the same `RUN`). Like
Gatsby, little-gatsby discards a `.cache` without `public` (it deletes the nodes and plugin caches):
plugins skip work on cache hits whose results are files in `public`, e.g. remark sub-plugins writing
images and linked files there, so with a mount for `.cache` alone every build is a cold one. A cache
mount's directory always exists, so little-gatsby treats an empty `public` like a missing one:
adding or pruning the `public` mount discards the `.cache` (one cold build).

## Registry caches and stacked images

BuildKit's registry and GitHub Actions caches (`--cache-to type=registry|gha`) reuse a layer only when
its inputs did not change, and the sources of a site do, so the layer of `gatsby build` is built
again each time, without the cache: they don't carry `.cache` to the next build.

Stacked images keep every file a build replaced in the layers below it: the image grows by each
build's layer and Docker allows about 125 layers. Squash it from time to time, e.g. every 50
builds or when the image gets twice as large as `.cache` and `public` (`du -sb .cache public`): build
from the base image again and copy `.cache` and `public` of the last image in one `COPY --from`.

## Measurements

What incremental builds of the benchmark site change in `.cache`, measured as image layers (each
build runs in an overlayfs mount stacked on the earlier builds, with
[`cache-diff.mjs`](../examples/benchmark/cache-diff.mjs) `--overlay`). A body edit appends to a post, a
title edit also changes the list and tag pages that show it:

| Per build, `.cache` layer                      | 3,000 posts | 20,000 posts | 100,000 posts |
| ---------------------------------------------- | ----------: | -----------: | ------------: |
| Nothing changed                                |     0.03 MB |      0.07 MB |       0.24 MB |
| One post's body edited (mean)                  |     0.14 MB |      0.31 MB |       0.98 MB |
| One post's title edited (mean)                 |     0.17 MB |      0.42 MB |       1.23 MB |
| Stack after a cold build and 11 / 7 / 5 builds |       49 MB |       320 MB |       1.57 GB |
| `.cache` after the last build                  |     47.9 MB |       318 MB |       1.57 GB |

(Measured before plugin cache values were compressed: the plugin cache was 1.06 GB of the 1.57 GB
at 100k posts, compression takes it to about half.)

A file-level sync transfers the same. `node cache-diff.mjs [--posts N] [--edits N] [--edit
post,title,tag,date] [--overlay]` in `examples/benchmark` measures them (`--overlay`: Linux, as
root). With a `.cache` of one data file for the nodes and one SQLite database for the plugin cache,
every layer held the whole `.cache` (57 MB at 3,000 posts, 348 MB at 20,000), at about the same
build times. At 100k and 400k posts, cold builds took 4–12% longer than with those single files
(sourcing reads remark's cache entries from several files) and builds with nothing changed 12–19%
longer (75 s → 84 s at 400k), with the same peak memory and a 13% smaller `.cache`.

How `.cache` is laid out, file by file: [Architecture: the `.cache` layout](architecture-cache-layout.md).

The [SQLite datastore](../packages/little-gatsby-datastore-sqlite) keeps its nodes in one database file
that changes on every build (591 MB per layer with 100k posts): use the default logfile store when
`.cache` travels as layers or is synced.
