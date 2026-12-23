# Decision: writing the pages

How the build writes `index.html` and `page-data.json` of every page, and the alternatives that were
measured. The numbers are from the [API site](benchmarks.md#data-from-an-api) of the benchmarks.

**Why it matters.** Every page is two files in directories of their own (`posts/<slug>/index.html`
and `page-data/posts/<slug>/page-data.json`). A build of 200,000 pages creates 400,000 directories
and files, and a build after a code change writes 200,000 of them again. In a cold build of the API
site, writing them took more than half of the query workers' time.

**What the build does:**

- [It writes synchronously](#synchronous-writes) in the worker that rendered the page, while the
  disk is fast.
- [The main thread creates the directories](#directories-from-the-main-thread) ahead of the workers.
- [It overwrites files that exist](#files-are-overwritten-in-place) in place.
- [It overlaps writes](#a-disk-that-is-slow-to-write-to) when the disk is slow.
- [Smaller changes](#smaller-changes), and [what all of them gain](#results).

```mermaid
flowchart TD
  R["page rendered in a query worker"] --> E{"does the file exist?<br/>(the previous build's HTML state)"}
  E -- no --> C["create it and write synchronously"]
  E -- yes --> O["overwrite it from the start"]
  O --> T{"new content shorter?"}
  T -- yes --> TR["truncate to the new length"]
  T -- no --> DONE["done: no blocks freed,<br/>no early writeback"]
  TR --> DONE
```

## Synchronous writes

`fs.promises.writeFile` takes three trips through libuv's thread pool (open, write, close; `mkdir` a
fourth). All worker threads of the process share that pool, which has 4 threads by default.

Writing 100,000 pages from 3 threads (2 files each, 0.5 ms of rendering per page) took 22–32 s
synchronously instead of 30–39 s, with less kernel time (11 s instead of 25 s on the first round).

The event loop still turns after every page. React schedules a callback per render that holds the
page. Without a turn, every page rendered in the main thread (one worker, e.g. on 2 CPUs) would stay
in memory until the end.

## Directories from the main thread

The main thread creates the directories of the next 512 pages that it hands out to the query
workers, in slices of about 0.5 ms between batches. It mostly waits for the workers meanwhile. A
worker still creates the directories of a page that the main thread didn't get to (see
`createDirectoriesAhead`).

This helps because a mkdir holds its parent directory's lock, and a large site's pages are in a few
parents (`posts/`, `page-data/posts/`). On ext4 a mkdir took 17–19 µs of CPU from one thread, and
31–35 µs from three at the same time. Slow ones made the workers hand theirs to the thread pool.

When the main thread's mkdirs go through the thread pool, it waits for them before it makes more.
Without that, its synchronous tries of the disk waited for the lock behind them, found the disk
slow, and kept it on the pool. (Builds on 2 CPUs then took 0.8 s longer than without the main
thread's help.)

Cold builds of the API site on a 4-vCPU VM's ext4 disk, without and with it in turn in each round
(medians; the build's time also as the median difference of a round):

|                                       | rounds | build                             | page step     | workers busy (on a CPU)       | the build's CPU          |
| ------------------------------------- | ------ | --------------------------------- | ------------- | ----------------------------- | ------------------------ |
| 100,000 posts                         | 10     | 25.5 → 24.4 s (−1.2 s), less in 9 | 17.2 → 15.9 s | 30.9 → 25.9 s (26.7 → 22.0 s) | 65.6 → 64.4 s, less in 6 |
| the same on 2 CPUs (2 workers)        | 10     | 37.6 → 35.2 s (−0.8 s), less in 6 | 28.1 → 26.0 s | 36.5 → 29.7 s (26.4 → 21.6 s) | 65.2 → 61.5 s, less in 6 |
| 20,000 posts of 33 KB (large profile) | 6      | 21.1 → 20.8 s (−0.3 s), less in 6 | 12.6 → 12.3 s | 20.2 → 18.8 s (17.8 → 16.7 s) | 53.5 → 52.6 s, less in 5 |

- The workers' CPU time was less in 10, 9, and 6 of the rounds. Most of what they saved went to the
  main thread instead.
- The peak memory (PSS) didn't change significantly.
- On 2 CPUs the difference in the build's time is within the rounds' noise.

## Files are overwritten in place

Files that exist are written from the start, and truncated only when the new content is shorter.
Truncating a file to zero frees its blocks, and the write allocates new ones. On ext4
(`auto_da_alloc`), closing such a file also starts its writeback at once.

Rewriting 100,000 pages, by how the files are replaced (seconds, lower is better):

```mermaid
xychart-beta
  x-axis ["in place", "truncated", "deleted + created", "temp file + rename"]
  y-axis "seconds" 0 --> 40
  bar [18, 36, 37, 39]
```

The previous build's HTML state says which files exist: none when `public/` was missing or empty,
and, without a state, every page's when `public/` holds the output of a completed build.

## Smaller changes

- **Output paths without `path.join`.** The paths of plain pages (`/a/b/`) are concatenated. The
  paths of all pages, for removing the files of deleted pages, are only computed when a page was
  deleted.
- **The worker that renders a page reads its page-data.json**, e.g. after a code change that left
  the query results as they were. The files are read in parallel and not copied over from the main
  thread. When a file has no result after all, the page's query runs in the main thread.
- **The pending build state** is written while the query workers start, without copies of the
  previous state's maps. (It is written before the first page, so the next build doesn't trust the
  files of a build that failed.)

## Results

The API site with the small profile on Node 22.23, without these changes and with them (4-vCPU / 15
GB VMs, ext4; `node bench.mjs --posts <n>`, one run each). The 100k and 200k columns ran on two VMs,
and the second one is slower: compare within a column.

| Posts (pages)                        | 100k (105,022), full |         delta | 200k (210,022), full |         delta |
| ------------------------------------ | -------------------: | ------------: | -------------------: | ------------: |
| **Cold build**                       |   60.6 → **48.6** s¹ | 45.7 → 30.6 s |   122.7 → **88.0** s | 99.6 → 68.9 s |
| **Warm build**, nothing changed      |      6.5 → **5.5** s |   4.2 → 3.6 s |    19.0 → **16.7** s | 12.3 → 10.6 s |
| **Warm build**, one post edited      |     10.0 → **8.5** s |   7.8 → 6.7 s |    27.0 → **25.0** s | 20.7 → 18.2 s |
| **Warm build**, post template edited |    25.0 → **10.1** s |  23.7 → 8.6 s |    69.2 → **33.5** s | 61.4 → 28.6 s |

¹ The median of 3 cold builds per version, each after emptying the output, `sync`, and 30 s for the
disk to settle (on the VM of the 200k runs).

- **Cold builds.** In the page query step (queries, rendering, and writing) of the 200k full-sync
  build, the 3 workers spent 28–31 s on the queries and 260 s rendering and writing the pages. With
  these changes that is 161 s, and the step took 70.0 s instead of 101.3 s. In the controlled cold
  builds with 100k posts the step took 39.1–46.2 s instead of 50.5–52.6 s.
- **Code changes.** Rendering all pages again from their page-data took 4.6 s instead of 18.8 s
  (105,022 pages), and 15.7 s instead of 50.8 s (210,022).
- **Warm builds** write few or no pages. With one post edited, saving the state at the end took 1.0
  s instead of 2.6 s at 200k posts, because the pending state is written while the query workers
  start.
- **Noise.** Cold builds on this disk varied a lot between runs. They create their files right after
  the files of the builds before were deleted, which the disk may still be freeing (ext4 with
  `discard`), and a build that rewrote all HTML files by truncating them leaves more of that work.
  In `bench.mjs` the second cold build of a run (delta sync) comes right after such a template
  build. Peak memory didn't change beyond the variation between runs.

## A disk that is slow to write to

A synchronous write is the fastest way onto a local disk, where it is a copy into the page cache
(0.02–0.1 ms a file). It is the slowest way onto a filesystem that takes milliseconds to create a
file: a bind mount of Docker Desktop, a network drive, or a disk under a scanner that reads every
new file. The thread that rendered the page waits for each of its two files and does nothing else.
With 10 ms a file, 3 workers build 130 pages a second, however fast they render.

So each thread measures its writes, and lets them overlap when they are slow:

1. **Synchronous** while 8 writes in a row take less than 1 ms on average.
2. **Overlapping** as soon as they can't any more (with the first write, when it takes 8 ms). The
   files are written through libuv's thread pool, and the thread goes on rendering. The files of up
   to 32 pages are in flight per thread, and at most half the pool's size. A batch of pages is
   reported as built when all its files are written, and a file that can't be written fails its
   page. `--verbose` says when a thread's writes begin to overlap, and what a write took.
3. **Tried again** after 512 files. When 8 synchronous writes take less than a quarter of a
   millisecond on average, e.g. because the slow ones were a burst of writeback, the writes are
   synchronous again. A try ends with the first write that is too slow for that, and the next one
   comes after twice as many files.

The CLI gives libuv's pool 16 threads per CPU (32 to 128) instead of 4, unless `UV_THREADPOOL_SIZE`
is set. A thread that waits for the disk needs no CPU, and with 4 threads for the whole process,
overlapping writes would be no faster than one synchronous write per worker.

### Measurements

The API site with the large profile (8,652 pages, 17,304 files) on 4 cores with 3 workers, Node
22.23. Every file creation in `public/` was delayed by an `LD_PRELOAD` shim that sleeps in
`open(…O_CREAT…)`. The columns are the step "run page queries and build static HTML":

| Creating a file takes              | Synchronous writes |    Now | Gatsby 5.13 |
| ---------------------------------- | -----------------: | -----: | ----------: |
| (a local disk)                     |              7.0 s |  7.0 s |      17.7 s |
| 10 ms longer                       |             67.1 s |  9.0 s |      50.5 s |
| …with 400,000 more nodes¹: (local) |          15–16.9 s | 16.8 s |     109.4 s |
| …10 ms longer                      |             72.9 s | 17.9 s |     145.0 s |
| …27 ms longer                      |                  – | 19.8 s |           – |

¹ A variant of the site whose post pages also query a second node type and sort its nodes: with none
of them in the rows above, with 400,000 here (the site of the runs behind [Garbage collection in
query workers](architecture-memory.md#garbage-collection-in-query-workers)). One run each.

- **Synchronous writes.** The workers rendered for 194 s in total, of which they were on a CPU for
  15 s. The step's line shows that (`workers busy 194.325s in total, 15.0s of it on a CPU`, see
  [What the build prints about it](architecture-memory.md#what-the-build-prints-about-it)).
- **Gatsby** is 5.13.7 with React 18.3, on the same site and machine with 3 worker processes. The
  number is its steps "run queries in workers", "Writing page-data.json…", and "Building static HTML
  for pages" together, without the 3–23 s of "stitching slices" that follow. It writes through the
  thread pool, 4 threads per process: its page-data step took 19 s longer with the delay, its HTML
  step 13 s.
