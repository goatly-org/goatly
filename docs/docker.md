# Incremental builds in Docker

An incremental build needs the `.cache` and `public` of the build before. This page compares the
ways to carry them from one Docker build to the next.

- [Which way to choose](#which-way-to-choose)
- [Cache mounts](#cache-mounts)
- [File-level sync](#file-level-sync)
- [Stacked images](#stacked-images)
- [What doesn't work](#what-doesnt-work)
- [Measurements](#measurements)

## Which way to choose

| How `.cache` travels                                                                                                               | What is transferred                                |
| ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| [Cache mounts](#cache-mounts) (`.cache` and `public`), on a builder that keeps them                                                | Nothing. The files stay on the builder.            |
| [File-level sync](#file-level-sync): rsync, rclone, `aws s3 sync`, restic, borg                                                    | About what the build changed                       |
| [Stacked images](#stacked-images): `FROM <previous image>`, then `RUN gatsby build`                                                | About what the build changed, in a layer per build |
| `COPY --from=<previous image> /app/.cache`, a cache mount exported as an archive, `actions/cache`, `--cache-to type=registry\|gha` | All of `.cache`, as a copy, an archive, or a layer |

goatly lays out `.cache` for this. An incremental build writes what changed into new files and
rewrites only small manifests. Files of earlier builds are only read, and deleted when they are
merged or compacted. This matters because overlayfs copies a file into the new layer when it is
opened for writing, even if nothing is written to it: a few large files that every build touches
would put the whole `.cache` into every layer. The files are described in [The `.cache`
layout](architecture-cache-layout.md).

Use the default logfile store when `.cache` travels as layers or is synced. The [SQLite
datastore](../packages/goatly-datastore-sqlite) keeps its nodes in one database file that changes on
every build (591 MB per layer with 100k posts).

## Cache mounts

Mount both `.cache` and `public`, and copy `public` out of the mount in the same `RUN`:

```dockerfile
RUN --mount=type=cache,target=/app/.cache \
    --mount=type=cache,target=/app/public \
    npx gatsby build && cp -r public /app/dist
```

With a mount for `.cache` alone, every build is a cold one. Like Gatsby, goatly discards a `.cache`
without `public`, because plugins skip work on cache hits whose results are files in `public`, e.g.
images that remark sub-plugins write there.

A cache mount's directory always exists, so goatly treats an empty `public` like a missing one.
Adding or pruning the `public` mount therefore discards the `.cache`, for one cold build.

## File-level sync

Restore `.cache` and `public` before the build, and sync them back after it. Tools that compare
files, such as rsync, `aws s3 sync`, or restic, then transfer about the amounts under
[Measurements](#measurements).

## Stacked images

Each build starts from the image of the build before. Its layer holds about what the build changed,
but the files it replaced stay in the layers below: the image grows by each build's layer, and
Docker allows about 125 layers.

Squash the image from time to time, e.g. every 50 builds, or when it gets twice as large as `.cache`
and `public` (`du -sb .cache public`): build from the base image again, and copy `.cache` and
`public` of the last image in one `COPY --from`.

## What doesn't work

BuildKit's registry and GitHub Actions caches (`--cache-to type=registry|gha`) reuse a layer only
when its inputs did not change. The sources of a site do change, so the layer of `gatsby build` is
built again each time, without the cache. These caches don't carry `.cache` to the next build.

## Measurements

What incremental builds of the benchmark site change in `.cache`, measured as image layers. A body
edit appends to a post. A title edit also changes the list and tag pages that show it.

| Per build, `.cache` layer                      | 3,000 posts | 20,000 posts | 100,000 posts |
| ---------------------------------------------- | ----------: | -----------: | ------------: |
| Nothing changed                                |     0.03 MB |      0.07 MB |       0.24 MB |
| One post's body edited (mean)                  |     0.14 MB |      0.31 MB |       0.98 MB |
| One post's title edited (mean)                 |     0.17 MB |      0.42 MB |       1.23 MB |
| Stack after a cold build and 11 / 7 / 5 builds |       49 MB |       320 MB |       1.57 GB |
| `.cache` after the last build                  |     47.9 MB |       318 MB |       1.57 GB |

A file-level sync transfers the same. These numbers are from before plugin cache values were
compressed: the plugin cache was 1.06 GB of the 1.57 GB at 100k posts, and compression takes it to
about half.

**Compared with single files.** With one data file for the nodes and one SQLite database for the
plugin cache, every layer held the whole `.cache` (57 MB at 3,000 posts, 348 MB at 20,000), at about
the same build times. At 100k and 400k posts, cold builds took 4–12% longer than with those single
files, because sourcing reads remark's cache entries from several files. Builds with nothing changed
took 12–19% longer (75 s → 84 s at 400k). The peak memory was the same, and `.cache` was 13%
smaller.

**Reproduce:** each build runs in an overlayfs mount stacked on the earlier builds. In
[`examples/benchmark`](../examples/benchmark), run `node cache-diff.mjs [--posts N] [--edits N]
[--edit post,title,tag,date] [--overlay]` (`--overlay` needs Linux and root).
