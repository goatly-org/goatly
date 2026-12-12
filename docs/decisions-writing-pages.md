# Decision: writing the pages

How the build writes `index.html` and `page-data.json` of every page, and the alternatives it
measured. The numbers are from the [API site](benchmarks.md#data-from-an-api) of the benchmarks.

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

Rewriting 100,000 pages, by how the files are replaced (seconds, lower is better):

```mermaid
xychart-beta
  x-axis ["in place", "truncated", "deleted + created", "temp file + rename"]
  y-axis "seconds" 0 --> 40
  bar [18, 36, 37, 39]
```

Every page is two files in directories of their own (`posts/<slug>/index.html` and
`page-data/posts/<slug>/page-data.json`), so a build of 200,000 pages creates 400,000 directories
and files, and a build after a code change writes 200,000 of them again. In a cold build of the
[API site](benchmarks.md#data-from-an-api), writing them took more than half of the query workers' time. What the build does
to keep that cheap:

- **Synchronous writes** in the worker that rendered the page, while the disk is fast (see
  [A disk that is slow to write to](#a-disk-that-is-slow-to-write-to)). `fs.promises.writeFile` takes
  three trips through libuv's thread pool (open, write, close; `mkdir` a fourth), which all worker
  threads of the process share (4 threads by default). Writing 100,000 pages from 3 threads (2
  files each, 0.5 ms of rendering per page) took 22–32 s instead of 30–39 s, with less kernel
  time (11 s instead of 25 s on the first round). The event loop still turns after every page:
  React schedules a callback per render that holds the page, and without a turn every page
  rendered in the main thread (one worker, e.g. on 2 CPUs) would stay in memory until the end.
- **The main thread creates the pages' directories**, those of the next 512 pages it hands out to
  the query workers, in slices of about 0.5 ms between handing out batches: it mostly waits for
  the workers meanwhile. A mkdir holds its parent directory's lock, and a large site's pages are in
  a few parents (`posts/`, `page-data/posts/`): on ext4 a mkdir took 17–19 µs of CPU from one
  thread and 31–35 µs from three at the same time, and slow ones made the workers hand theirs to
  the thread pool. A worker still creates the directories of a page the main thread didn't get to
  (see `createDirectoriesAhead`). Cold builds of the API site with 100,000 posts on a 4-vCPU VM's
  ext4 disk, 10 rounds that each built both in turn (medians): the step took 17.2 s instead of
  18.6 s, the workers were busy 28.1 s instead of 34.1 s (23.1 s of it on a CPU instead of 27.3 s),
  and the build took 25.6 s instead of 26.7 s – less in each of the 10 rounds.
- **Files that exist are overwritten in place**: written from the start, and truncated only when
  the new content is shorter. Truncating a file to zero frees its blocks and the write allocates
  new ones, and on ext4 (`auto_da_alloc`) closing such a file starts its writeback at once.
  Rewriting those 100,000 pages took 18 s in place, 36 s truncated, 37 s deleted and created again
  and 39 s via a temporary file and a rename. Which files exist comes from the previous build's
  HTML state (none when `public/` was missing or empty; without a state, every page's when
  `public/` holds the output of a completed build).
- **Output paths without `path.join`**: those of plain page paths (`/a/b/`) are concatenated, and
  the paths of all pages for removing the files of deleted pages are only computed when a page was
  deleted.
- **The worker that renders a page reads its page-data.json** (unchanged query results, e.g.
  after a code change), in parallel and not copied over from the main thread. When the file has no
  result after all, the page's query runs in the main thread.
- **The pending build state** (written before the first page, so the next build doesn't trust the
  files of a build that failed) is written while the query workers start, without copies of the
  previous state's maps.

The API site with the small profile on Node 22.23, without these changes and with them (4-vCPU /
15 GB VMs, ext4; `node bench.mjs --posts <n>`, one run each). The 100k and 200k columns ran on two
VMs (the second one slower): compare within a column.

| Posts (pages)                        | 100k (105,022), full |         delta | 200k (210,022), full |         delta |
| ------------------------------------ | -------------------: | ------------: | -------------------: | ------------: |
| **Cold build**                       |   60.6 → **48.6** s¹ | 45.7 → 30.6 s |   122.7 → **88.0** s | 99.6 → 68.9 s |
| **Warm build**, nothing changed      |      6.5 → **5.5** s |   4.2 → 3.6 s |    19.0 → **16.7** s | 12.3 → 10.6 s |
| **Warm build**, one post edited      |     10.0 → **8.5** s |   7.8 → 6.7 s |    27.0 → **25.0** s | 20.7 → 18.2 s |
| **Warm build**, post template edited |    25.0 → **10.1** s |  23.7 → 8.6 s |    69.2 → **33.5** s | 61.4 → 28.6 s |

¹ The median of 3 cold builds per version, each after emptying the output, `sync` and 30 s for the
disk to settle (on the VM of the 200k runs).

- **Cold builds**: in the page query step (queries, rendering and writing) of the 200k full-sync
  build the 3 workers spent 28–31 s on the queries and 260 s rendering and writing the pages; with
  these changes 161 s, and the step took 70.0 s instead of 101.3 s. In the controlled cold builds
  with 100k posts the step took 39.1–46.2 s instead of 50.5–52.6 s.
- **Code changes**: rendering all pages again from their page-data took 4.6 s instead of 18.8 s
  (105,022 pages) and 15.7 s instead of 50.8 s (210,022).
- **Warm builds** write few or no pages; with one post edited, saving the state at the end took
  1.0 s instead of 2.6 s at 200k posts (the pending state is written while the query workers start).
- Cold builds on this disk varied a lot between runs: they create their files right after the
  files of the builds before were deleted, which the disk may still be freeing (ext4 with
  `discard`), and a build that rewrote all HTML files by truncating them leaves more of that work.
  In `bench.mjs` the second cold build of a run (delta sync) comes right after such a template
  build. Peak memory didn't change beyond the variation between runs.

## A disk that is slow to write to

A synchronous write is the fastest way onto a local disk, where it is a copy into the page cache
(0.02–0.1 ms a file). It is the slowest way onto a filesystem that takes milliseconds to create a
file – a bind mount of Docker Desktop, a network drive, a disk under a scanner that reads every
new file: the thread that rendered the page waits for each of its two files and does nothing
else. A build is then as fast as its workers divided by that wait, however fast it renders: with
10 ms a file, 3 workers build 130 pages a second.

So each thread measures its writes, and lets them overlap when they are slow:

- While 8 synchronous writes in a row take less than 1 ms on average, writes stay synchronous.
- As soon as they can't any more (with the first write, when it takes 8 ms), the files are written
  through libuv's thread pool, and the thread goes on rendering: the files of up to 32 pages are
  in flight per thread (half the pool's size at most). A batch of pages is reported as built when
  all its files are written, as before, and a file that can't be written fails its page.
  `--verbose` says when a thread's writes begin to overlap, and what a write took.
- After 512 files the disk is tried again with synchronous writes: 8 that take less than a quarter
  of a millisecond on average (the slow ones were a burst of writeback, say) make the writes
  synchronous again. A try ends with the first write that is too slow for that, and the next one
  comes after twice as many files.
- The CLI gives libuv's pool 16 threads per CPU (32 to 128) instead of 4, unless
  `UV_THREADPOOL_SIZE` is set: a thread that waits for the disk needs no CPU, and with 4 threads
  for the whole process overlapping writes would be no faster than one synchronous write per
  worker.

The API site with the large profile (8,652 pages, 17,304 files) on 4 cores with 3 workers, Node
22.23, with every file creation in `public/` delayed (an `LD_PRELOAD` shim that sleeps in
`open(…O_CREAT…)`) – the step "run page queries and build static HTML", and for comparison
Gatsby 5.13.7 with React 18.3 on the same site and machine (3 worker processes; its steps "run
queries in workers", "Writing page-data.json…" and "Building static HTML for pages" together,
without the 3–23 s of "stitching slices" that follow):

| Creating a file takes              | Synchronous writes |    Now | Gatsby 5.13 |
| ---------------------------------- | -----------------: | -----: | ----------: |
| (a local disk)                     |              7.0 s |  7.0 s |      17.7 s |
| 10 ms longer                       |             67.1 s |  9.0 s |      50.5 s |
| …with 400,000 more nodes¹: (local) |          15–16.9 s | 16.8 s |     109.4 s |
| …10 ms longer                      |             72.9 s | 17.9 s |     145.0 s |
| …27 ms longer                      |                  – | 19.8 s |           – |

¹ a variant of the site whose post pages also query a second node type and sort its nodes: with
none of them in the rows above, with 400,000 here (the site of the runs behind
[Garbage collection in query workers](architecture-memory.md#garbage-collection-in-query-workers)).
One run each.

With synchronous writes the workers rendered for 194 s in total, of which they were on a CPU for
15 s; the step's line shows that (`workers busy 194.325s in total, 15.0s of it on a CPU`, see
[Architecture: memory](architecture-memory.md#garbage-collection-in-query-workers)). Gatsby writes
through the thread pool, 4 threads per process: its page-data step took 19 s longer with the
delay, its HTML step 13 s.
