# Benchmarks: @goatly/image and gatsby-plugin-image

`@goatly/image` compared with the plugins it replaces, `gatsby-plugin-image`, `gatsby-plugin-sharp`
and `gatsby-transformer-sharp` (on [sharp](https://sharp.pixelplumbing.com)), on the same site:
image processing alone, cold and warm builds, the develop server's images and peak memory, on
Node and Bun, with and without AVIF, by format, and the size and quality of the outputs. Both run
on goatly: the numbers compare the image plugins, not goatly with Gatsby (that is
[docs/benchmarks.md](../../docs/benchmarks.md)).

## Contents

- [Summary](#summary)
- [The prebuilt addon](#the-prebuilt-addon)
- [Setup](#setup)
- [Image processing alone](#image-processing-alone)
- [Builds](#builds)
- [Develop](#develop)
- [Bun](#bun)
- [Without AVIF](#without-avif)
- [By format](#by-format)
- [Output size and quality](#output-size-and-quality)
- [Where the difference comes from](#where-the-difference-comes-from)
- [Caveats](#caveats)
- [Reproducing](#reproducing)

## Summary

The prebuilt addon (sharp's libvips 8.18.8, as installed from npm) against gatsby-plugin-image,
gatsby-plugin-sharp and gatsby-transformer-sharp on sharp 0.35.6 (the same libvips): 104 photos
(100 generated camera-sized JPEGs and the example's own 4 small ones), a gallery site's queries
(16 outputs per photo in JPEG, WebP and AVIF; 12 without AVIF), median of 3 runs on a 4-core Linux
VM, at commit `d3ef753`:

|                                                                       | gatsby-plugin-image (sharp) |    @goatly/image (libvips) |
| --------------------------------------------------------------------- | --------------------------: | -------------------------: |
| **Cold build**, Node                                                  |                     220.4 s | **185.3 s** (1.19× faster) |
| … on Bun                                                              |                     209.1 s | **185.4 s** (1.13× faster) |
| **Cold build without AVIF**, Node                                     |                      35.0 s |  **33.3 s** (1.05× faster) |
| Cold build, peak memory (PSS), Node                                   |                     1675 MB |      **905 MB** (46% less) |
| … on Bun                                                              |                      976 MB |       **893 MB** (9% less) |
| … without AVIF, Node                                                  |                      924 MB |      **582 MB** (37% less) |
| Warm build (nothing changed), Node                                    |                       2.0 s |                  **1.3 s** |
| **develop**: an image's first request, median latency (six at a time) |                     3100 ms | **2168 ms** (1.43× faster) |
| … on Bun                                                              |                     2947 ms | **2169 ms** (1.36× faster) |
| … without AVIF (a WebP instead of an AVIF), Node                      |                      193 ms |  **161 ms** (1.20× faster) |
| develop, the page's other outputs, Node                               |                     199.3 s | **137.9 s** (1.45× faster) |
| develop, peak memory (PSS), Node                                      |                     1249 MB |      **749 MB** (40% less) |
| Image processing alone, Node                                          |                     202.7 s | **176.8 s** (1.15× faster) |
| … without AVIF                                                        |                      27.4 s |  **25.9 s** (1.06× faster) |
| Images written                                                        |               1680, 59.1 MB |              1680, 59.0 MB |

- **The addon is faster everywhere**: in builds and in develop, on Node and Bun, with and without
  AVIF, with 10–15% less CPU time (702 s against 799 s in a cold build on Node). Without AVIF, its
  lead in a cold build (1.05×) is within a run's spread on the sharp side (34.8–35.4 s against
  31.5–33.4 s).
- **Memory is lower**, by 37–48% on Node and 9–17% on Bun, where gatsby-plugin-sharp uses less than
  on Node. Much of the difference on Node is glibc's malloc thresholds, which the addon sets for
  its process (see [Where the difference comes from](#where-the-difference-comes-from)); that
  wasn't measured again with the prebuilt addon.
- **AVIF is slower with sharp's libvips than with Ubuntu's.** develop's first AVIF requests take
  2168 ms with the prebuilt addon, against 1427 ms with the addon built on Ubuntu 24.04's libvips
  (below). The difference is the encoder, not the addon's code: in image processing alone with a
  job per output, AVIF only and six at a time, as in develop, 20 photos (80 AVIFs) take

  | AVIF, a job per output, six at a time | Ubuntu's libvips 8.15 (libheif 1.17, aom 3.8) | sharp's libvips 8.18 (libheif 1.23, aom 3.15) |
  | ------------------------------------- | --------------------------------------------: | --------------------------------------------: |
  | the addon at `4ac7170`                |                                        22.4 s |                                        34.6 s |
  | the addon now                         |                                        22.4 s |                                        30.1 s |
  | output size, PSNR, SSIM (now)         |                     2.10 MB, 32.48 dB, 0.9011 |                     2.24 MB, 32.43 dB, 0.9044 |

  gatsby-plugin-sharp encodes with sharp's, so the comparison is the same encoder on both sides.
  An addon built against a system libvips (`node scripts/build-native.mjs --system-libvips`) uses
  the system's encoder.

The numbers below are from before the prebuilt addon: the addon built against Ubuntu 24.04's
libvips at earlier commits, before the changes in [The prebuilt addon](#the-prebuilt-addon), and
the sections after it measured that addon. Same photos and site, Node 22, median of 3 runs on a
4-core Linux VM:

|                                                                       | gatsby-plugin-image (sharp) |   @goatly/image (libvips) |
| --------------------------------------------------------------------- | --------------------------: | ------------------------: |
| **Cold build**                                                        |                     231.1 s | **176.8 s** (1.3× faster) |
| **Cold build without AVIF**                                           |   **37.0 s** (1.17× faster) |                    43.3 s |
| Cold build, peak memory (PSS)                                         |                     1550 MB |     **788 MB** (49% less) |
| … both with the same malloc thresholds                                |                      902 MB |     **788 MB** (13% less) |
| Cold build without AVIF, peak memory (PSS)                            |                      887 MB |     **572 MB** (36% less) |
| Warm build (nothing changed)                                          |                       2.2 s |                 **1.5 s** |
| **develop**: an image's first request, median latency (six at a time) |                     3294 ms | **1427 ms** (2.3× faster) |
| … without AVIF (a WebP instead of an AVIF)                            |                      203 ms | **173 ms** (1.18× faster) |
| develop, peak memory (PSS)                                            |                     1202 MB |     **647 MB** (46% less) |
| … both with the same malloc thresholds                                |                      768 MB |     **647 MB** (16% less) |
| Images written                                                        |               1680, 59.1 MB |             1680, 58.2 MB |

- **AVIF decides the build times.** Encoding AVIF is most of the work (87% of sharp's CPU time in
  the [by-format](#by-format) runs). The addon's AVIF jobs, encoded by Ubuntu 24.04's libheif 1.17
  and aom 3.8 (sharp bundles libheif 1.23 and aom 3.15), take 28–32% less CPU time with the same
  settings, and write files 11% smaller in all (larger at 150 px), with a slightly lower PSNR and
  SSIM: the encoders don't do the same work, and their time at equal quality wasn't compared.
- **For JPEG and WebP, gatsby-plugin-sharp builds faster.** Both write the same files (byte for
  byte, for a job with one output), but the addon spends 5–25% more CPU time on them in image
  processing alone (3% more in a cold build without AVIF), and its jobs with several outputs keep
  fewer cores busy. Without AVIF, gatsby-plugin-sharp builds 1.17× faster (1.33× in image
  processing alone).
- **develop is faster with the addon** for the first requests measured (AVIFs 2.3×, or WebPs 1.18×
  without AVIF) and the page's other outputs. develop runs a job per requested output, and
  gatsby-plugin-sharp's job queue runs one job fewer than the physical cores (3 of 4 here). In image
  processing alone with a job per output, one more job at a time (4, with `GATSBY_CPU_COUNT=5`)
  makes gatsby-plugin-sharp faster than the addon for JPEG and WebP; for AVIF, the addon's 2.0× lead
  there is the queue (1.33×) and the rest, mostly the encoder (1.5×). develop itself wasn't run with
  a queue of 4, and part of its AVIF gap isn't explained.
- **Memory is lower, mostly from malloc's thresholds.** With their default settings, the addon
  uses 20–52% less peak memory in builds, in develop and in image processing alone, on Node and
  Bun. In a cold build and in develop on Node with AVIF (the one setup measured both ways), most of
  that is glibc's malloc thresholds, which the addon fixes for its process and gatsby-plugin-sharp
  can get from two environment variables: with the same thresholds, the addon uses 13–16% less
  there, and 36% more in image processing alone (see
  [Where the difference comes from](#where-the-difference-comes-from)). The warm build's
  difference (24%) isn't the thresholds (22% with them); Bun and the runs without AVIF weren't
  measured with them.
- **Bun** (with AVIF) gives about the same times. gatsby-plugin-sharp uses less memory on Bun than
  on Node in a cold build and in develop, so the addon's memory advantage there is about a quarter
  instead of about half.

## The prebuilt addon

Everything after this section was measured with the addon built against Ubuntu 24.04's libvips
(8.15.1, with libheif 1.17 and aom 3.8), at earlier commits, before the changes below. The
prebuilt addons link sharp's libvips (8.18.8, with sharp's libheif and aom), which changed the
picture: with it, the addon at those commits kept 2.6 of 4 CPUs busy with AVIF and was 1.5×
slower than gatsby-plugin-sharp. Three changes followed:

- **AVIF on several threads.** From libvips 8.16, `heifsave` gives libvips' thread count to the
  AV1 encoder. The addon had set it to 1 (one thread per pipeline, as its outputs run side by side
  on its own threads), so each AVIF was encoded on one thread. libvips keeps its thread count now
  (one per CPU), and each image is marked to run its pipelines on one libvips worker instead
  (`VIPS_META_CONCURRENCY`). The images are decoded sequentially into memory in a pipeline with that
  mark: with random access, libvips' loader would decode them on as many workers as it has
  threads first, which only take turns for the decoder.
- **Four threads per CPU.** The addon's threads mostly wait while libvips' threads decode, resize
  and encode their output: with one per CPU, the CPUs were idle about 30% of the time.
- **A job per `gatsbyImageData` call** instead of one per format: the source is decoded once for
  all of the call's outputs, and a job's longest output doesn't leave CPUs idle.

[Image processing alone](#image-processing-alone) on 20 generated photos (the jobs of the
gallery's queries: 16 outputs per photo with AVIF, 12 without), Node 22, in one session with the
runs interleaved, 3 rounds, median and range. gatsby-plugin-sharp's own job function
(`IMAGE_PROCESSING`) runs its jobs on sharp 0.35.6 (the workspace overrides gatsby-plugin-sharp's
`^0.32.6`), a job per format; "64 libuv threads" is the pool goatly's CLI sets on 4 CPUs (the
benchmark leaves libuv's default of 4). The addon before is the one at commit `4ac7170`, with a job
per format; after, with a job per call (and, in the last column, a job per format):

| wall time                       | sharp              | sharp, 64 libuv threads | addon before       | **addon after**        | after, a job per format |
| ------------------------------- | ------------------ | ----------------------- | ------------------ | ---------------------- | ----------------------- |
| JPEG and WebP                   | 5.85 s (5.61–6.02) | 5.63 s (5.60–5.92)      | 7.13 s (6.94–7.89) | **5.73 s** (5.52–6.12) | 6.51 s (6.45–6.65)      |
| JPEG and WebP, a job per output | 7.45 s (7.18–7.52) | 7.61 s (7.41–8.13)      | 7.06 s (6.98–7.23) | **7.07 s** (6.91–7.19) | 7.02 s (6.96–7.43)      |
| JPEG, WebP and AVIF             | 41.6 s (40.8–43.7) | 42.5 s (41.7–43.4)      | 61.4 s (59.3–65.7) | **36.3 s** (35.5–37.0) | 38.8 s (35.6–40.6)      |

| CPU time and peak RSS (medians) | sharp           | sharp, 64 libuv threads | addon before    | **addon after** |
| ------------------------------- | --------------- | ----------------------- | --------------- | --------------- |
| JPEG and WebP                   | 20.5 s, 450 MB  | 20.7 s, 587 MB          | 19.8 s, 354 MB  | 18.4 s, 367 MB  |
| JPEG and WebP, a job per output | 21.0 s, 314 MB  | 21.2 s, 400 MB          | 24.3 s, 220 MB  | 24.2 s, 235 MB  |
| JPEG, WebP and AVIF             | 152.3 s, 726 MB | 153.8 s, 1105 MB        | 155.2 s, 511 MB | 141.0 s, 617 MB |

- With AVIF, the addon is now 1.15× faster than gatsby-plugin-sharp (1.17× with goatly's 64 libuv
  threads), with 7% less CPU time and 15% less peak memory (44% less than with 64 libuv threads);
  1.7× faster than before.
- Without AVIF, it takes about as long as gatsby-plugin-sharp (2% less; 2% more than with 64 libuv
  threads, within the spread), with 11% less CPU time and 18% less peak memory (37%).
- With a job per output, as develop runs them, it is 5% faster than gatsby-plugin-sharp, and as
  fast as before, though with 15% more CPU time (as before).
- The job per call is worth 12% without AVIF and 6% with it.

The JPEGs and WebPs are the same as before, byte for byte. The AVIFs differ (the encoder runs on
several threads), but are the same from one run to the next; against the same reference as
[Output size and quality](#output-size-and-quality):

| AVIF, 80 outputs | total size | mean PSNR | mean SSIM |
| ---------------- | ---------: | --------: | --------: |
| sharp 0.35.6     |    2.36 MB |  32.52 dB |    0.9068 |
| addon before     |    2.38 MB |  32.54 dB |    0.9081 |
| addon after      |    2.26 MB |  32.45 dB |    0.9057 |

The builds and develop with the prebuilt addon are in the [Summary](#summary), on Node and Bun,
with and without AVIF.

## Setup

**Machine**: a 4-core VM (Intel Xeon @ 2.10 GHz), 15 GB RAM, Ubuntu 24.04.5 (glibc 2.39), ext4.
Node 22.23.5 and Bun 1.4.4 (`bun --bun`). Nothing else ran during the benchmarks.

**Plugins**:

|                  | gatsby-plugin-image (sharp)                                                                           | @goatly/image (libvips)                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Packages         | gatsby-plugin-image 3.16.0, gatsby-plugin-sharp 5.16.0, gatsby-transformer-sharp 5.16.0, sharp 0.35.6 | @goatly/image (this repository), its addon built with `build:native` (release) |
| libvips          | 8.18.8, bundled with sharp                                                                            | 8.15.1, Ubuntu's (`libvips42t64`)                                              |
| JPEG, WebP, AVIF | mozjpeg (0826579), libwebp 1.6.0, libheif 1.23.7 with aom 3.15.3                                      | libjpeg-turbo 2.1.5, libwebp 1.3.2, libheif 1.17.6 with aom 3.8.2              |

Both use their defaults: quality 50, progressive JPEGs with optimized Huffman tables (no MozJPEG
settings), and AVIF with 4:4:4 chroma at effort 4.

**Site**: [`examples/gallery`](../../examples/gallery) (Gatsby's three plugins) and
[`examples/gallery-libvips`](../../examples/gallery-libvips) (`@goatly/image`), identical but for
the plugins, with the same photos: 100 generated by [`bench/generate.mjs`](bench/generate.mjs) and
the example's own 4. The generated photos are camera-sized JPEGs (quality 90, 4:2:0): 12 MP
(4032×3024, landscape and portrait), 24 MP (6000×4000) and 6 MP (3000×2000), 3.6 MB on average.
They approximate the statistics of photos (detail at every scale: fractal noise with a 1/f
spectrum, blended with the example's photos for edges and flat areas), are all different, and are
the same on every machine. The example's 4 are 1600×1067, about 20 KB each.

The site's queries, as a gallery has them:

- the index page: every photo with
  `gatsbyImageData(width: 600, placeholder: BLURRED, formats: [AUTO, WEBP, AVIF])`: 150, 300,
  600 and 1200 px wide in JPEG, WebP and AVIF, and a blurred placeholder;
- a page per photo:
  `gatsbyImageData(layout: FULL_WIDTH, placeholder: DOMINANT_COLOR, breakpoints: [480, 960])`: 480
  and 960 px in JPEG and WebP.

That is 16 outputs per photo, in 5 jobs (one per format and query), and with the site's two
`StaticImage`s, 1680 images in a build. [Without AVIF](#without-avif), the index page has
`formats: [AUTO, WEBP]`: 12 outputs per photo, 1264 images.

**Measurements**: each scenario runs 3 times, the plugins alternating which goes first; the tables
show the median and, in brackets, the range. Memory is the peak of the whole process tree, sampled
from `/proc` every 100 ms
([`examples/benchmark/measure.mjs`](../../examples/benchmark/measure.mjs)): PSS (resident memory,
shared pages split between the processes that share them), or RSS for the single process of [Image
processing alone](#image-processing-alone). CPU time is user plus system time of all processes. The
site's `node_modules` holds a copy of `@goatly/image` as a package manager installs it (not the
workspace link, which goatly would hash into its cache key as a local plugin).

**Jobs and threads**: goatly runs one job per CPU at a time (4 here). gatsby-plugin-sharp's job
function queues its jobs and runs one fewer than the physical cores at a time (3 here, where each
of the 4 cores runs one thread; Gatsby's own setting, `cpuCoreCount() - 1`), with all the outputs
of a job at once, as sharp pipelines on libuv's thread pool (sharp's concurrency set to 1).
goatly's CLI sets that pool to 16 threads per CPU (64 here);
[`bench/throughput.mjs`](bench/throughput.mjs) leaves it at libuv's default of 4. The addon runs
its jobs on a thread pool of its own (one thread per CPU, libvips with one thread per operation),
a job's outputs side by side. goatly reads `GATSBY_CPU_COUNT` only for a build's worker threads,
not for how many jobs it runs at a time. In both, libaom may run threads of its own for each AVIF
it encodes (sharp's documentation of `concurrency()` says 4); that wasn't checked.

**Code**: the Node rows of [Image processing alone](#image-processing-alone) and
[Builds](#builds) were measured at commit `fa00673`; everything else at `cc1dc8c`, after two fixes
to goatly's develop server for gatsby-plugin-sharp's lazy images, which don't change how builds
run jobs.

## Image processing alone

[`bench/throughput.mjs`](bench/throughput.mjs): the jobs that the site's queries create for the
100 generated photos (1600 outputs), run by each plugin's own job function (gatsby-plugin-sharp's
`IMAGE_PROCESSING` and `@goatly/image`'s), as many at once as goatly runs jobs (one per CPU),
without a site. The wall time is that of the jobs (not of starting the process or reading the
photos' sizes); CPU time and peak RSS are those of the whole process.

|           | gatsby-plugin-image (sharp) | @goatly/image (libvips) |
| --------- | --------------------------: | ----------------------: |
| wall time |       211.1 s (199.4–216.6) |   175.6 s (172.3–176.3) |
| outputs/s |               7.6 (7.4–8.0) |           9.1 (9.1–9.3) |
| CPU time  |       782.0 s (738.8–802.8) |   629.3 s (613.9–630.6) |
| peak RSS  |            802 MB (801–892) |        630 MB (607–633) |

## Builds

`goatly build` without `.cache` and `public` (cold), then again with nothing changed (warm).

|                     | gatsby-plugin-image (sharp) | @goatly/image (libvips) |
| ------------------- | --------------------------: | ----------------------: |
| cold build          |       231.1 s (222.6–239.1) |   176.8 s (174.4–183.6) |
| cold build CPU time |       827.8 s (799.6–856.1) |   631.1 s (624.5–655.2) |
| cold build peak PSS |         1550 MB (1526–1818) |        788 MB (748–803) |
| warm build          |             2.2 s (2.0–2.3) |         1.5 s (1.5–1.6) |
| warm build peak PSS |            410 MB (402–411) |        310 MB (308–312) |
| images written      |                        1680 |                    1680 |
| image bytes         |                     59.1 MB |                 58.2 MB |

## Develop

`goatly develop` processes images when the browser requests them (both plugins:
gatsby-plugin-sharp's lazy images, and `@goatly/image`'s), one output per request.
gatsby-plugin-sharp runs the output as a goatly job (its middleware calls `createJob`: the input is
hashed and the job goes through its job queue, 3 at a time); `@goatly/image` processes it directly
(4 at a time). The benchmark starts the server without `.cache`, requests the index page's page
data, and then, for each of the 104 photos, the image that a browser at 1x picks: the 600 px AVIF,
six requests at a time (a browser's connections per host; a real browser requests them lazily, as
they scroll into view). Then the same again (now written), and then the index page's other 1144
outputs, also six at a time. The latencies are those of the requests: the time an image waits behind
the others is part of them.

|                                      | gatsby-plugin-image (sharp) | @goatly/image (libvips) |
| ------------------------------------ | --------------------------: | ----------------------: |
| start (no `.cache`)                  |             1.8 s (1.8–1.9) |         1.5 s (1.4–1.5) |
| index page data                      |          2.26 s (2.07–2.30) |      2.20 s (2.06–3.33) |
| the shown images, first request: all |          62.2 s (60.5–64.0) |      26.7 s (24.2–27.9) |
| … per image, median                  |         3294 ms (3274–3317) |     1427 ms (1304–1492) |
| … per image, p95                     |         5007 ms (4951–5341) |     2470 ms (2323–2572) |
| again (written): per image, median   |            3.2 ms (1.9–3.7) |        1.9 ms (1.9–3.1) |
| the page's other outputs: all        |       209.9 s (206.4–223.4) |   124.0 s (119.2–127.5) |
| peak PSS while serving images        |         1202 MB (1193–1297) |        647 MB (623–663) |

## Bun

The same benchmarks (with AVIF), with goatly and [`bench/throughput.mjs`](bench/throughput.mjs)
run by Bun (`bun --bun`):

|                                               | gatsby-plugin-image (sharp) | @goatly/image (libvips) |
| --------------------------------------------- | --------------------------: | ----------------------: |
| image processing alone: wall time             |       208.4 s (195.6–209.1) |   173.9 s (170.4–179.6) |
| … CPU time                                    |       786.6 s (740.3–790.4) |   623.9 s (612.0–639.2) |
| … peak RSS                                    |            797 MB (730–872) |        584 MB (569–593) |
| cold build                                    |       223.6 s (213.1–227.4) |   182.3 s (177.2–190.5) |
| … CPU time                                    |       839.8 s (800.9–853.0) |   648.0 s (633.5–679.1) |
| … peak PSS                                    |         1075 MB (1022–1096) |        797 MB (735–807) |
| warm build                                    |             2.1 s (2.1–2.3) |         1.4 s (1.4–1.5) |
| … peak PSS                                    |            387 MB (387–396) |        300 MB (297–303) |
| develop: start (no `.cache`)                  |             2.0 s (1.9–2.1) |         1.5 s (1.5–1.7) |
| develop: the shown images, first request: all |          60.3 s (60.2–67.1) |      25.4 s (23.9–26.0) |
| … per image, median                           |         3219 ms (3205–3619) |     1335 ms (1253–1435) |
| … per image, p95                              |         4957 ms (4787–5365) |     2372 ms (2162–2401) |
| develop: the page's other outputs: all        |       193.5 s (193.3–202.9) |   120.6 s (117.2–124.6) |
| develop: peak PSS while serving images        |            882 MB (846–960) |        649 MB (615–650) |

The times are within 8% of Node's (most within 5%), except gatsby-plugin-sharp's develop start
(2.0 instead of 1.8 s). gatsby-plugin-image's peak memory is lower than on Node in a cold build
(1075 instead of 1550 MB) and in develop (882 instead of 1202 MB), while the addon's is about the
same: on Bun, the addon uses about a quarter less memory there, instead of about half. In image
processing alone, gatsby-plugin-sharp's is the same as on Node (797 MB), and the addon's 7% lower:
27% less than gatsby-plugin-sharp's, instead of 21%. Why gatsby-plugin-sharp's memory differs
between the runtimes wasn't investigated.

## Without AVIF

The index page with `formats: [AUTO, WEBP]` (Node): JPEG and WebP only, 1200 outputs in image
processing alone, 1264 images in a build; develop requests the 600 px WebP of each photo first,
then the page's other 728 outputs.

|                                               | gatsby-plugin-image (sharp) | @goatly/image (libvips) |
| --------------------------------------------- | --------------------------: | ----------------------: |
| image processing alone: wall time             |          28.6 s (28.6–30.7) |      38.1 s (37.7–38.7) |
| … CPU time                                    |       102.9 s (102.2–110.7) |   119.3 s (117.2–119.4) |
| … peak RSS                                    |            507 MB (502–510) |        408 MB (407–411) |
| cold build                                    |          37.0 s (35.5–37.5) |      43.3 s (43.0–44.3) |
| … CPU time                                    |       131.6 s (125.7–132.8) |   135.3 s (134.1–138.0) |
| … peak PSS                                    |            887 MB (878–934) |        572 MB (556–598) |
| warm build                                    |             2.2 s (2.0–2.3) |         1.4 s (1.3–1.5) |
| … peak PSS                                    |            398 MB (396–406) |        315 MB (300–317) |
| image bytes                                   |                     47.3 MB |                 47.6 MB |
| develop: start (no `.cache`)                  |             1.8 s (1.7–1.9) |         1.5 s (1.4–1.6) |
| develop: the shown images, first request: all |          3.56 s (3.52–3.75) |      2.98 s (2.94–2.99) |
| … per image, median                           |            203 ms (197–208) |        173 ms (169–180) |
| … per image, p95                              |            291 ms (276–310) |        232 ms (228–241) |
| develop: the page's other outputs: all        |          24.1 s (23.3–24.6) |      20.4 s (20.2–20.7) |
| develop: peak PSS while serving images        |            828 MB (819–855) |        394 MB (381–409) |

Without AVIF, a cold build takes a sixth (sharp) to a quarter (the addon) of the time, and
gatsby-plugin-sharp builds faster than the addon; develop is still faster with the addon, and
memory still lower. [By format](#by-format) shows why.

## By format

Image processing alone ([`bench/throughput.mjs`](bench/throughput.mjs)), one format at a time, on 20
of the generated photos (Node). The jobs are those of the site's queries, in two ways:

- **a job per format**, as a build runs them: `gatsbyImageData` creates one job per format and
  query (the index page's 4 widths, the photo page's 2), which processes all of its outputs;
- **a job per output** (`--split`), as develop runs them: a request processes one output.

Here the CPU time is that of the jobs alone (`cpuSeconds`, not the whole process as in
[Image processing alone](#image-processing-alone)), and peak RSS is the process's maximum
(`peakRssMB`, from `getrusage`), not sampled. In each of the 3 rounds, gatsby-plugin-sharp ran
first.

| format, jobs                   |   wall time: sharp | wall time: libvips |       CPU time: sharp |     CPU time: libvips |
| ------------------------------ | -----------------: | -----------------: | --------------------: | --------------------: |
| JPEG (120 outputs), per format | 2.36 s (2.36–2.62) | 3.04 s (2.94–3.12) |    8.57 s (8.53–9.43) |    9.66 s (9.50–9.67) |
| JPEG, per output               | 3.09 s (3.00–3.10) | 2.82 s (2.79–3.02) |    8.80 s (8.60–8.87) |    9.80 s (9.63–10.6) |
| WebP (120 outputs), per format | 3.76 s (3.72–3.77) | 4.40 s (4.30–4.52) |    13.4 s (13.3–13.6) |    14.5 s (13.8–14.6) |
| WebP, per output               | 4.85 s (4.72–5.04) | 4.03 s (3.97–4.09) |    13.8 s (13.4–14.1) |    14.5 s (14.3–14.9) |
| AVIF (80 outputs), per format  | 39.6 s (39.0–42.1) | 26.7 s (26.6–28.4) | 142.6 s (138.1–149.3) | 102.1 s (101.4–107.5) |
| AVIF, per output               | 51.1 s (48.1–51.3) | 26.3 s (25.1–27.7) | 144.5 s (137.5–147.0) |  103.5 s (98.4–109.0) |

Cores kept busy (of 4: the median over the runs of CPU time divided by wall time):

|                           | JPEG | WebP | AVIF |
| ------------------------- | ---: | ---: | ---: |
| sharp, a job per format   | 3.61 | 3.57 | 3.55 |
| sharp, a job per output   | 2.87 | 2.85 | 2.86 |
| libvips, a job per format | 3.18 | 3.21 | 3.80 |
| libvips, a job per output | 3.48 | 3.60 | 3.93 |

- AVIF is 87% of sharp's CPU time per format (142.6 of 164.6 s) and 81% of the addon's (102.1 of
  126.3 s): with AVIF, the AVIF encoder decides.
- For JPEG and WebP, the addon spends 5–13% more CPU time. With a job per format, as in a build,
  sharp is 1.29× faster for JPEG and 1.17× for WebP; with a job per output, as in develop, the
  addon is 1.10× (within the spread of the runs) and 1.20× faster (in the later session below:
  the same time for JPEG, and 1.18× faster for WebP).
- The addon takes the same CPU time either way (within 1.5%), but its jobs per format keep fewer
  cores busy than its jobs per output. gatsby-plugin-sharp keeps fewer cores busy with a job per
  output.

gatsby-plugin-sharp with other settings: with a job queue of 4 instead of 3 (`GATSBY_CPU_COUNT=5`:
its queue runs `cpuCoreCount() - 1` jobs at a time), and with libuv's thread pool at 64 threads,
as goatly's CLI sets it (`UV_THREADPOOL_SIZE=64`).

With a job per output, gatsby-plugin-sharp with its default queue of 3 and with a queue of 4, and
the addon, in a later session, the three interleaved (3 rounds; wall time, and the median of the
cores kept busy):

| a job per output                |               JPEG |               WebP |               AVIF |
| ------------------------------- | -----------------: | -----------------: | -----------------: |
| sharp, a queue of 3             | 2.83 s (2.76–2.95) | 4.59 s (4.53–4.67) | 47.6 s (44.7–48.8) |
| sharp, a queue of 4             | 2.32 s (2.23–2.39) | 3.53 s (3.42–3.86) | 35.7 s (35.5–36.3) |
| libvips                         | 2.86 s (2.62–3.10) | 3.90 s (3.81–3.92) | 23.8 s (23.0–25.7) |
| cores busy: sharp, a queue of 3 |               2.81 |               2.82 |               2.88 |
| cores busy: sharp, a queue of 4 |               3.60 |               3.63 |               3.69 |
| cores busy: libvips             |               3.45 |               3.53 |               3.91 |

With a queue of 4, gatsby-plugin-sharp keeps 3.6–3.7 cores busy with a job per output too, takes
18% (JPEG), 23% (WebP) and 25% (AVIF) less time, and is faster than the addon for JPEG (1.23×)
and WebP (1.10×), though not for AVIF (the addon is 1.50× faster).

With a job per format, in the session after By format's (about 40 minutes later; 3 runs):

| a job per format                  |               JPEG |               WebP |               AVIF |
| --------------------------------- | -----------------: | -----------------: | -----------------: |
| sharp, a queue of 4               | 2.37 s (2.31–2.37) | 3.53 s (3.34–3.69) | 39.9 s (36.8–40.4) |
| sharp, 64 libuv threads           | 2.27 s (2.26–2.29) | 3.50 s (3.50–3.61) | 40.6 s (39.8–42.5) |
| peak RSS: sharp, a queue of 4     |   405 MB (380–417) |   365 MB (358–383) |   603 MB (585–639) |
| peak RSS: sharp, 64 libuv threads |   540 MB (522–551) |   493 MB (484–500) |  978 MB (958–1115) |

With a job per format, libuv's 4 threads limit how many outputs run at a time, whether the queue
runs 3 jobs or 4, so a queue of 4 should run them as the default does (By format's runs of the
default, in the earlier session: 2.36, 3.76 and 39.6 s, up to 6% different). With 64 libuv threads
(and the default queue), the time is within 4% of a queue of 4's (JPEG 4% less, WebP 1% less, AVIF
2% more), and the peak memory 33–62% higher (35–44% against By format's runs of the default: a queue
of 4's AVIF runs peaked lower than the default's, 603 against 704 MB): all the outputs of the jobs
in flight run at once.

## Output size and quality

[`bench/quality.mjs`](bench/quality.mjs) compares each output of the 20 photos' jobs (a job per
format, as in a build) with a reference made from the source by sharp: the same size and crop,
Lanczos 3 with `fastShrinkOnLoad: false` (libjpeg's shrink-on-load only down to twice the output's
size), uncompressed. PSNR is over the RGB pixels, SSIM over the luma (8×8 windows, every 4 pixels);
both are the mean over the outputs.

| format | outputs | size: sharp | size: libvips | PSNR: sharp | PSNR: libvips | SSIM: sharp | SSIM: libvips |
| ------ | ------: | ----------: | ------------: | ----------: | ------------: | ----------: | ------------: |
| JPEG   |     120 |     5.30 MB |       5.32 MB |    32.32 dB |      32.32 dB |      0.9069 |        0.9075 |
| WebP   |     120 |     4.15 MB |       4.20 MB |    31.72 dB |      31.74 dB |      0.8841 |        0.8860 |
| AVIF   |      80 |     2.35 MB |       2.12 MB |    32.52 dB |      32.52 dB |      0.9071 |        0.9035 |

And AVIF with a job per output, where both encoders get the same pixels (as the identical JPEGs
and WebPs show):

| format           | outputs | size: sharp | size: libvips | PSNR: sharp | PSNR: libvips | SSIM: sharp | SSIM: libvips |
| ---------------- | ------: | ----------: | ------------: | ----------: | ------------: | ----------: | ------------: |
| AVIF, per output |      80 |     2.35 MB |       2.09 MB |    32.52 dB |      32.48 dB |      0.9071 |        0.9014 |

- **JPEG and WebP**: with a job per output, all 240 JPEG and WebP files of the 20 photos are byte
  for byte sharp's: the same shrink-on-load, resize and encoder settings give the same pixels and
  the same bytes. With a job per format, the largest output of each job is still sharp's; the
  smaller ones are resized from the job's single decode (a larger image) rather than from a
  decode of their own, and differ a little: they are 1.4% (JPEG) and 4.0% (WebP) larger (0.4% and
  1.1% over all outputs), with the same or a slightly higher mean PSNR and SSIM.
- **AVIF**: the encoders differ. With the same pixels and settings, the addon's files are 11%
  smaller in all, with a PSNR 0.04 dB and an SSIM 0.006 lower (means over the outputs). That
  depends on the size: the addon's 150 px files are 7% larger, its 300 px files 3% smaller, its
  600 px files 15% smaller and its 1200 px files 11% smaller, and the total is mostly the 1200 px
  files. (With a job per format, 3 of the 4 sizes are also resized differently: 10% smaller in
  all, 6% larger at 150 px, with the same PSNR and an SSIM 0.004 lower.) Which of the two is more
  efficient (smaller at the same quality) would take a comparison at several qualities, which
  wasn't made.

## Where the difference comes from

**AVIF: different encoder builds.** The addon encodes AVIF with Ubuntu 24.04's libheif 1.17.6 and
aom 3.8.2 (through libvips 8.15), sharp with the libheif 1.23.7 and aom 3.15.3 it bundles (through
libvips 8.18), both with the same settings (quality 50, effort 4, 4:4:4). The addon's AVIF jobs take
28% less CPU time, whether a job has one output or several (32% less with a job per output in the
later interleaved session). The encoders don't do the same work, though: given the same pixels, the
addon's files are 11% smaller in all, with a slightly lower PSNR and SSIM ([Output size and
quality](#output-size-and-quality)). How they compare at equal quality, and whether the versions,
their build options, aom's threads or libvips' saver make the difference, wasn't investigated. With
AVIF, the saving outweighs everything else: in image processing alone, the addon's CPU time is 20%
lower (629 instead of 782 s), although it spends more on JPEG and WebP.

**JPEG and WebP: the same bytes, more CPU time.** With a job per output, the outputs are the same
bytes, so both do the same task (not necessarily with the same code), and the addon spends 11% more
CPU time on JPEGs and 5% more on WebPs in By format's runs, and 25% and 6% more in the later
interleaved session (16% more in image processing alone without AVIF, 3% more in a cold build
without AVIF). Its libraries are Ubuntu's builds of older versions (libvips 8.15.1, libjpeg-turbo
2.1.5, libwebp 1.3.2, Highway 1.0.7, against sharp's libvips 8.18.8, mozjpeg, libwebp 1.6.0 and
Highway 1.4.0). Whether those, their build options or the addon's own pipeline cause the extra time
wasn't investigated.

**Jobs per format: the addon keeps fewer cores busy.** gatsby-plugin-sharp reads a job's file into
a buffer, makes one sharp pipeline of it and `clone()`s that for every output: each output decodes
the JPEG again, at the size that output needs (libjpeg's shrink-on-load), and a job's outputs run
side by side, each streamed from the decoder to the encoder. The addon decodes a job's image once,
at the shrink-on-load of its largest output, into memory, and resizes every output from it, side
by side. That saves no CPU time: its jobs per format and per output take the same CPU time (within
1.5%). Why wasn't measured: the decodes it skips are scaled ones (to a quarter or an eighth of the
size, though libjpeg still reads all of the file), and its smaller outputs are resized from a
larger image instead. And its jobs per format keep 3.2 cores busy for JPEG and WebP, where its jobs
per output keep 3.5–3.6 and gatsby-plugin-sharp's jobs per format 3.6 (in image processing alone
without AVIF: 3.1 against 3.6). Why wasn't investigated. Together with the extra CPU time, this is
gatsby-plugin-sharp's lead without AVIF: per format, it is 1.29× faster for JPEG and 1.17× for
WebP. In the cold build without AVIF, the cores matter more: the addon's build takes 3% more CPU
time (135.3 against 131.6 s) but keeps 3.1 cores busy against 3.5, and takes 17% longer.

**Jobs per output: gatsby-plugin-sharp runs 3 at a time.** Its job queue runs one job fewer than the
physical cores, so with a job per output it processes 3 outputs at a time on 4 cores: 2.8–2.9 cores
busy, against the addon's 3.5–3.9. With a queue of 4 (`GATSBY_CPU_COUNT=5`, which goatly also reads
for a build's worker threads, but not for how many jobs it runs at a time), in one session with the
runs interleaved, its jobs per output take 18–25% less time, and it is faster than the addon for
JPEG (2.32 against 2.86 s) and WebP (3.53 against 3.90 s), though not for AVIF (35.7 against 23.8
s). For AVIF, the addon's 2.00× lead there is the queue (1.33×) and the rest (1.50×): the jobs' CPU
time, mostly the encoder's (sharp's with a queue of 4 takes 1.43× the addon's: 132.4 against 92.9
s), and the cores kept busy (3.9 against 3.7). develop itself wasn't run with a queue of 4, but its
gap without AVIF fits these runs: the first WebPs' total time is 1.19× (the median latency 1.18×),
against 1.18× here. With AVIF, develop's gap is larger: 2.33× (the median 2.31×) against 2.00× here.
gatsby-plugin-sharp's develop requests also go through goatly's jobs (the input hashed, a job record
written), the addon's don't; what the rest of the difference is wasn't investigated.

**libuv's thread pool.** goatly's CLI sets libuv's pool to 64 threads here;
[`bench/throughput.mjs`](bench/throughput.mjs) leaves it at 4. With 64, gatsby-plugin-sharp's jobs
per format take about the same time (within 4% of the same session's runs with a queue of 4, which
run jobs per format the same way), but 33–62% more memory (35–44% more than the default's runs in By
format): all the outputs of the jobs in flight run at once instead of 4 at a time. That may be part
of why its peak memory in a cold build (1550 MB PSS) is twice its peak in image processing alone
(802 MB RSS); this wasn't measured separately.

**Memory: mostly malloc's thresholds.** On glibc, the addon fixes malloc's mmap threshold at
1 MiB (and its trim threshold at 2 MiB) for the process. glibc would raise the mmap threshold to
each larger mapped block that is freed (up to 32 MiB), and the trim threshold to twice that, so
freed image buffers (megabytes each) would stay in the heaps of the threads that used them.
gatsby-plugin-sharp gets the same thresholds from glibc's environment variables
(`MALLOC_MMAP_THRESHOLD_=1048576 MALLOC_TRIM_THRESHOLD_=2097152`), and the addon glibc's own with
`GOATLY_IMAGE_MMAP_THRESHOLD=0`. sharp's own answer to glibc's fragmentation is another allocator:
on glibc without jemalloc, it lowers its default concurrency to 1 "to help reduce memory
fragmentation" (gatsby-plugin-sharp sets 1 anyway). gatsby-plugin-sharp with jemalloc wasn't
measured. Both ways (Node, with AVIF, 3 runs each):

|                                  | sharp, glibc's thresholds |     sharp, 1 MiB | libvips, glibc's thresholds | libvips, 1 MiB (its default) |
| -------------------------------- | ------------------------: | ---------------: | --------------------------: | ---------------------------: |
| Image processing alone, peak RSS |          802 MB (801–892) | 463 MB (440–475) |         1329 MB (1180–1394) |             630 MB (607–633) |
| Cold build, peak PSS             |       1550 MB (1526–1818) | 902 MB (822–947) |         1295 MB (1238–1453) |             788 MB (748–803) |
| Warm build, peak PSS             |          410 MB (402–411) | 396 MB (375–410) |            307 MB (305–314) |             310 MB (308–312) |
| develop, peak PSS                |       1202 MB (1193–1297) | 768 MB (735–773) |         1199 MB (1194–1240) |             647 MB (623–663) |

With glibc's own thresholds, the addon uses more memory than gatsby-plugin-sharp in image
processing alone, less in a cold build, and as much in develop. With 1 MiB, both use 36–53% less
there (in a warm build, about as much), and the addon uses 13% less than gatsby-plugin-sharp in a
cold build and 16% less in develop, but 36% more in image processing alone. So most of the addon's
lead in a cold build and in develop is the thresholds, which gatsby-plugin-sharp can have too.

Each variant in that table ran hours after the runs it is compared with, so its times say little
about the thresholds' cost: with them, the addon took 5% more CPU time in image processing alone
(629 instead of 600 s) but 2% less in a cold build (631 instead of 645 s), and gatsby-plugin-sharp
the same time in image processing alone but 6–8% less in a cold build and in develop. In one
session with the four interleaved (image processing alone on 20 photos, all formats, a job per
format, 3 rounds; CPU time of the jobs alone, peak RSS from `getrusage`):

|           | sharp, glibc's thresholds |          sharp, 1 MiB | libvips, glibc's thresholds |        libvips, 1 MiB |
| --------- | ------------------------: | --------------------: | --------------------------: | --------------------: |
| wall time |        40.5 s (39.0–44.9) |    39.9 s (38.6–46.0) |          29.7 s (29.0–32.7) |    30.3 s (30.0–33.5) |
| CPU time  |     149.8 s (142.6–163.4) | 145.4 s (141.9–167.4) |       108.8 s (104.9–119.6) | 111.0 s (108.5–124.8) |
| peak RSS  |          680 MB (613–720) |      426 MB (421–431) |           951 MB (832–1063) |      539 MB (536–567) |

The four ran in the same order in every round: gatsby-plugin-sharp with glibc's thresholds, then
with 1 MiB, then the addon with 1 MiB, then with glibc's. With the thresholds, the addon took 2–4%
more CPU time and 2–3% more wall time in every round (2% more in the medians, and 5% more CPU time
in the 100-photo runs above), and gatsby-plugin-sharp took between 3% less and 2% more (no
consistent difference), for 43% (the addon) and 37% (sharp) less peak memory; with the same
thresholds, the addon used 27% more than gatsby-plugin-sharp.

## Caveats

- **Generated photos.** They approximate the statistics of camera photos, but they aren't photos:
  real photos compress differently (encoding time and file sizes depend on the content). Their sizes
  are those of phone and camera photos, the most expensive case for a site; smaller sources make
  decoding a smaller share of the work.
- **Different library versions.** sharp bundles newer versions of libvips, libheif, aom and
  libwebp (and mozjpeg) than Ubuntu 24.04's, which the addon links. They may cause much of the
  difference (AVIF's encoding time and file sizes, the CPU time for JPEG and WebP), but that
  wasn't tested: neither plugin ran with the other's libraries. The addon with another system's
  libvips (newer libheif and aom, or a libvips built with mozjpeg) would give other numbers.
- **AVIF quality** is compared at the same settings, with PSNR and SSIM; not at the same file size,
  and not with a perceptual metric made for AVIF's artifacts.
- **One machine**: a 4-core VM on a shared host, one thread per core. With more CPUs, goatly runs
  more jobs at a time (one per logical CPU), and gatsby-plugin-sharp one fewer than the physical
  cores: with two threads per core (8 cores, 16 threads), 7 jobs against the addon's 16 threads in
  develop; whether that widens or narrows the gap with a job per output depends on what a core's
  second thread adds, which wasn't measured (without it, 8 cores: 7 against 8).
  [`bench/throughput.mjs`](bench/throughput.mjs) leaves libuv's pool at 4 threads, which limits
  gatsby-plugin-sharp to 4 pipelines at a time on more than 4 CPUs (set `UV_THREADPOOL_SIZE` there
  to compare).
- **Spread and sessions.** The ranges in brackets show the spread between the 3 runs of a set:
  mostly under 10% for the times of image processing and builds (up to 19% in the short runs on 20
  photos), up to 15% for develop's image latencies, and much more for times of a few seconds or
  milliseconds (the index page data: 2.06–3.33 s; the images already written: 1.9–3.7 ms); up to
  28% for memory. Each set of runs was made separately, over about six hours, and the same setup
  differed by up to 11% between sets: comparisons between tables from different sets carry that
  much more uncertainty. Two comparisons that would otherwise cross sets were also made in one
  session, with the runs interleaved: gatsby-plugin-sharp's queue against the addon with a job per
  output, and the malloc thresholds' cost and memory in image processing alone. The memory of a
  cold build and of develop with the same thresholds compares runs hours apart (and at two commits
  that don't change how builds run jobs); their ranges don't overlap.

- **By format** runs are short for JPEG and WebP (2 to 5 seconds of jobs, 3 runs each), and their
  ranges are up to 11% wide: differences of a few percent there are within the spread.
- **The same framework, different paths.** Both columns are goatly builds, but the plugins reach
  goatly differently: gatsby-plugin-sharp's images go through goatly's implementation of Gatsby's
  jobs API (in develop too: the input hashed, a job record written, goatly's job limit before
  gatsby-plugin-sharp's own queue), and the addon's develop images don't. goatly's
  implementation isn't Gatsby's; Gatsby's own build and develop aren't measured here.
- **develop** is measured with a script that requests the images, not with a browser: six
  requests at a time, as a browser's HTTP/1.1 connections per host, all of the page's images at
  once (a browser loads them as they scroll into view). Its CPU time wasn't measured.

## Reproducing

On Linux (memory is read from `/proc`), with Rust, libvips with its development files and an
AVIF encoder (on Ubuntu 24.04: `apt install libvips-dev libheif-plugin-aomenc`, see
[Installation](README.md#installation)) and, for the Bun runs, Bun 1.4, from the repository root:

```bash
pnpm install
```

```bash
pnpm build
```

```bash
pnpm --filter @goatly/image build:native
```

Then, in `packages/goatly-image` (the first two take about an hour each on 4 cores, the third
about 12 minutes; `--runs 1` for a quick look):

```bash
node bench/bench.mjs --photos 100 --runs 3
```

```bash
node bench/bench.mjs --photos 100 --runs 3 --runtime bun
```

```bash
node bench/bench.mjs --photos 100 --runs 3 --avif no
```

The malloc thresholds (each about half an hour):

```bash
MALLOC_MMAP_THRESHOLD_=1048576 MALLOC_TRIM_THRESHOLD_=2097152 node bench/bench.mjs --photos 100 --runs 3 --sites sharp
```

```bash
GOATLY_IMAGE_MMAP_THRESHOLD=0 node bench/bench.mjs --photos 100 --runs 3 --sites libvips
```

[`bench/bench.mjs`](bench/bench.mjs) generates the photos once (into `bench/work`, with sharp from
`examples/gallery`), prints the tables, and writes the logs to `bench/work/logs`
(`--scenarios` picks some of `throughput`, `build` and `develop`). By format, on 20 photos:

```bash
node bench/generate.mjs --photos 20
```

```bash
mkdir -p bench/work/formats
for run in 1 2 3; do
  for impl in sharp libvips; do
    for format in jpg webp avif; do
      node bench/throughput.mjs --impl $impl --photos bench/work/photos-20 --formats $format --json bench/work/formats/$impl-$format-$run.json
      node bench/throughput.mjs --impl $impl --photos bench/work/photos-20 --formats $format --split --json bench/work/formats/$impl-$format-split-$run.json
    done
  done
done
```

The tables show the median (and range) of `wallSeconds` and `cpuSeconds` over the 3 runs, and the
median of `cpuSeconds / wallSeconds`. gatsby-plugin-sharp with a queue of 4, with a job per
output, interleaved with its default and the addon:

```bash
mkdir -p bench/work/session
for run in 1 2 3; do
  for format in jpg webp avif; do
    node bench/throughput.mjs --impl sharp --photos bench/work/photos-20 --formats $format --split --json bench/work/session/sharp-$format-split-$run.json
    GATSBY_CPU_COUNT=5 node bench/throughput.mjs --impl sharp --photos bench/work/photos-20 --formats $format --split --json bench/work/session/sharp-queue4-$format-split-$run.json
    node bench/throughput.mjs --impl libvips --photos bench/work/photos-20 --formats $format --split --json bench/work/session/libvips-$format-split-$run.json
  done
done
```

And with a job per format, with a queue of 4 and with 64 libuv threads (the peak RSS rows are the
median and range of `peakRssMB`):

```bash
mkdir -p bench/work/extra
for run in 1 2 3; do
  for format in jpg webp avif; do
    GATSBY_CPU_COUNT=5 node bench/throughput.mjs --impl sharp --photos bench/work/photos-20 --formats $format --json bench/work/extra/sharp-queue4-$format-$run.json
    UV_THREADPOOL_SIZE=64 node bench/throughput.mjs --impl sharp --photos bench/work/photos-20 --formats $format --json bench/work/extra/sharp-uv64-$format-$run.json
  done
done
```

The malloc thresholds in one session:

```bash
mkdir -p bench/work/session
for run in 1 2 3; do
  node bench/throughput.mjs --impl sharp --photos bench/work/photos-20 --json bench/work/session/sharp-all-$run.json
  MALLOC_MMAP_THRESHOLD_=1048576 MALLOC_TRIM_THRESHOLD_=2097152 node bench/throughput.mjs --impl sharp --photos bench/work/photos-20 --json bench/work/session/sharp-malloc-all-$run.json
  node bench/throughput.mjs --impl libvips --photos bench/work/photos-20 --json bench/work/session/libvips-all-$run.json
  GOATLY_IMAGE_MMAP_THRESHOLD=0 node bench/throughput.mjs --impl libvips --photos bench/work/photos-20 --json bench/work/session/libvips-glibc-all-$run.json
done
```

That the JPEGs and WebPs of a job per output are sharp's:

```bash
for impl in sharp libvips; do
  node bench/throughput.mjs --impl $impl --photos bench/work/photos-20 --formats jpg,webp --split --keep --out bench/work/split-$impl
done
```

```bash
diff -r bench/work/split-sharp bench/work/split-libvips && echo identical
```

Output size and quality (all formats, a job per format):

```bash
node bench/throughput.mjs --impl sharp --photos bench/work/photos-20 --keep
```

```bash
node bench/throughput.mjs --impl libvips --photos bench/work/photos-20 --keep
```

```bash
node bench/quality.mjs --photos bench/work/photos-20 sharp=bench/work/throughput-sharp libvips=bench/work/throughput-libvips
```

The sizes by width (format, width, plugin, bytes):

```bash
for f in jpg webp avif; do for w in 150 300 480 600 960 1200; do for impl in sharp libvips; do
  find bench/work/throughput-$impl -name "*-$w.$f" -printf '%s\n' | awk -v k="$f $w $impl" '{s += $1} END {if (s) print k, s}'
done; done; done
```

AVIF with a job per output (its sizes by width: the command above, in
`bench/work/split-avif-$impl`):

```bash
for impl in sharp libvips; do
  node bench/throughput.mjs --impl $impl --photos bench/work/photos-20 --formats avif --split --keep --out bench/work/split-avif-$impl
done
```

```bash
node bench/quality.mjs --photos bench/work/photos-20 sharp=bench/work/split-avif-sharp libvips=bench/work/split-avif-libvips
```
