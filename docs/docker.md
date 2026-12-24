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

| Per build, `.cache` layer             | 3,000 posts | 20,000 posts | 100,000 posts |
| ------------------------------------- | ----------: | -----------: | ------------: |
| Nothing changed                       |     0.03 MB |      0.07 MB |       0.23 MB |
| One post's body edited (mean)         |     0.12 MB |      0.25 MB |       1.05 MB |
| One post's title edited (mean)        |     0.13 MB |      0.37 MB |       1.42 MB |
| `.cache` after the cold build         |     28.9 MB |       192 MB |        901 MB |
| `.cache` after 51 / 7 / 5 more builds |     29.6 MB |       192 MB |        901 MB |
| Stack of all these layers             |     35.2 MB |       194 MB |        907 MB |

A file-level sync transfers the same files. The largest layer of the 50 edits at 3,000 posts was
0.28 MB, from a build that merged files of the plugin cache.

### Compared with Gatsby

The same site and edits with Gatsby 5.16.1. It keeps nodes and the plugin cache in two LMDB
databases of one file each. A build writes to the node database even when nothing changed, and to
both when a post did, so the layer holds the whole files:

| Gatsby (goatly)                       |      3,000 posts |      20,000 posts |     100,000 posts |
| ------------------------------------- | ---------------: | ----------------: | ----------------: |
| `.cache` after the cold build         |  94 MB (28.9 MB) |   421 MB (192 MB) |  1.87 GB (901 MB) |
| `.cache` after 51 / 7 / 5 more builds | 140 MB (29.6 MB) |  1.37 GB (192 MB) |  5.38 GB (901 MB) |
| Layer: nothing changed                |  52 MB (0.03 MB) |  883 MB (0.07 MB) | 4.28 GB (0.23 MB) |
| Layer: one post's body edited (mean)  | 108 MB (0.12 MB) | 1.30 GB (0.25 MB) | 5.36 GB (1.05 MB) |
| Stack of all these layers             |  5.43 GB (35 MB) |  9.10 GB (194 MB) |  27.6 GB (907 MB) |

Gatsby's growth is in the node database: at 100,000 posts, it went from 0.65 GB to 4.14 GB in the
first build after the cold one, and stayed at that size. At 3,000 posts, `.cache` grew over about 20
builds and then leveled off. With 100,000 posts, Gatsby failed because it opened more files than the
container's limit of 20,000, so for this column `gatsby-source-filesystem` was patched to read 256
files at a time.

### Compression of the plugin cache

goatly compresses each large value of the plugin cache by itself, with zstd. That makes `.cache`
smaller on disk and doesn't change which files a build writes, so the layers of incremental builds
stay as small as without it. But registries store layers as `.tar.gz`, and gzip gets less out of
values that are compressed already. A layer with the whole `.cache`, from a cold build or after
squashing, is therefore **larger to push and pull**:

| `.cache` of a cold build         | On disk, uncompressed | On disk, compressed | `.tar.gz`, uncompressed | `.tar.gz`, compressed |
| -------------------------------- | --------------------: | ------------------: | ----------------------: | --------------------: |
| 3,000 real pages (posthog.com's) |                135 MB |               87 MB |                   40 MB |                 46 MB |
| 3,000 generated posts            |                 47 MB |               29 MB |                  7.8 MB |               12.5 MB |
| 20,000 generated posts           |                315 MB |              192 MB |                   52 MB |                 83 MB |
| 100,000 generated posts          |              1,518 MB |              901 MB |                  251 MB |                410 MB |

The generated posts repeat the same words, which gzip finds across posts, so the real pages say more
about a real site. An archive compressed with zstd, like those of `actions/cache`, grows more: 27 MB
to 45 MB for the real pages (level 3). For the layer of one edit it hardly matters: about 0.05 MB as
a `.tar.gz` with compressed values, 0.04 MB without.

### Compared with single files

An earlier measurement. With one data file for the nodes and one SQLite database for the
plugin cache, every layer held the whole `.cache` (57 MB at 3,000 posts, 348 MB at 20,000), at about
the same build times. At 100k and 400k posts, cold builds took 4–12% longer than with those single
files, because sourcing reads remark's cache entries from several files. Builds with nothing changed
took 12–19% longer (75 s → 84 s at 400k). The peak memory was the same, and `.cache` was 13%
smaller.

### Reproduce

Each build runs in an overlayfs mount stacked on the earlier builds. In
[`examples/benchmark`](../examples/benchmark), run `node cache-diff.mjs [--posts N] [--edits N]
[--edit post,title,tag,date] [--overlay] [--gzip] [--gatsby path]`. `--overlay` needs Linux and root,
and `--gzip` also packs each layer as a `.tar.gz`. `--gatsby` builds with the Gatsby installed in that
directory (set `FAST_HASH=1`). The column of uncompressed values comes from a build of goatly with the
compression turned off in `cache.ts`, and the real pages are Markdown files of posthog.com's
repository. An MB is 1,048,576 bytes.
