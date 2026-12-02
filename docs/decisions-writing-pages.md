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
file – a bind mount of Docker Desktop, a network drive, a disk under an antivirus scanner: the
thread that rendered the page waits for each of its two files and does nothing else. A build is
then as fast as its workers divided by that wait, however fast it renders: with 27 ms a file, 5
workers build 90 pages a second (8,443 pages in 100 s, at 57 ms of a worker's time per page – while
the same pages render in 4–5 ms each when nothing is written, and Gatsby, which writes its files
through the thread pool, builds them at 300 a second).

So each thread measures its writes, and lets them overlap when they are slow:

- While 8 synchronous writes in a row take less than 1 ms on average, writes stay synchronous.
- Otherwise the files are written through libuv's thread pool, and the thread goes on rendering:
  the files of up to 32 pages are in flight per thread (half the pool's size at most). A batch of
  pages is reported as built when all its files are written, as before, and a file that can't be
  written fails its page.
- Every 512 files the disk is tried again with 8 synchronous writes: when they take less than a
  quarter of a millisecond on average (the slow ones were a burst of writeback, say), the writes
  are synchronous again.
- The CLI gives libuv's pool 16 threads per CPU (32 to 128) instead of 4, unless
  `UV_THREADPOOL_SIZE` is set: a thread that waits for the disk needs no CPU, and with 4 threads
  for the whole process overlapping writes would be no faster than one synchronous write per
  worker.

The API site with the large profile (8,652 pages, 17,304 files), 3 workers on 4 cores, with every
file creation in `public/` delayed (an `LD_PRELOAD` shim that sleeps in `open(…O_CREAT…)`) – the
step "run page queries and build static HTML":

| Creating a file takes | Synchronous writes                     | Now    |
| --------------------- | -------------------------------------- | ------ |
| (a local disk)        | 15.0–16.9 s                            | 16.9 s |
| 10 ms longer          | 72.9 s (191.7 s of the workers' time)  | 23.2 s |
| 27 ms longer          | about 160 s (17,304 files × 27 ms ÷ 3) | 19.8 s |

(One run each; the builds with the delay ran while another build used the machine.) The step's
line shows the waiting: `workers busy 191.682s in total, 15.000s of it on a CPU`.
