# @goatly/image

`gatsby-plugin-image`, `gatsby-plugin-sharp` and `gatsby-transformer-sharp` for
[goatly](../goatly), in one plugin and without [sharp](https://sharp.pixelplumbing.com). Images are
processed by [libvips](https://www.libvips.org), the library sharp is built on, through a Rust
Node-API addon that uses the [`libvips` crate](https://crates.io/crates/libvips).

Sites keep their code. The GraphQL API is gatsby-transformer-sharp's: `childImageSharp` with
`gatsbyImageData`, `fixed`, `fluid`, `resize` and `original`, with the same arguments, enums and
results. The components and helpers are gatsby-plugin-image's: `GatsbyImage`, `StaticImage`,
`getImage`, `getSrc`, `getSrcSet`, `getImageData`, `withArtDirection`, `generateImageData`,
`getLowResolutionImageURL`, `Placeholder` and `MainImage`. Plugins that call gatsby-plugin-sharp
or gatsby-plugin-image themselves (gatsby-remark-images, gatsby-source-contentful) work unchanged:
goatly loads this package's modules for their `require` ([Usage](#usage)).

It installs 4 packages (about 24 MB) with no known vulnerabilities, where Gatsby's three plugins install
205 packages (about 82 MB) and sharp 0.32, with 9 vulnerabilities reported by `npm audit`
([Install size and dependencies](#install-size-and-dependencies)).

```ts
// gatsby-config.ts
export default {
  plugins: [
    { resolve: "gatsby-source-filesystem", options: { name: "images", path: "./src/images" } },
    "@goatly/image", // instead of gatsby-plugin-image, gatsby-plugin-sharp, gatsby-transformer-sharp
  ],
}
```

```tsx
import { GatsbyImage, StaticImage, getImage } from "@goatly/image" // or "gatsby-plugin-image"

export default function Page({ data }) {
  return (
    <>
      <StaticImage src="../images/logo.png" alt="" width={48} placeholder="none" />
      <GatsbyImage image={getImage(data.file)!} alt="A photo" />
    </>
  )
}

export const query = graphql(`
  query Page {
    file(name: { eq: "photo" }) {
      childImageSharp {
        gatsbyImageData(width: 600, placeholder: BLURRED, formats: [AUTO, WEBP, AVIF])
      }
    }
  }
`)
```

On Linux (glibc and musl, x64 and arm64), macOS (Apple silicon and Intel) and Windows (x64 and
arm64) it installs ready to use:
the addon is prebuilt, with libvips from sharp's own prebuilt packages (see
[Installation](#installation)).
[`examples/gallery-libvips`](../../examples/gallery-libvips) is a site that uses it.

- [Installation](#installation)
- [Usage](#usage)
- [Plugin options](#plugin-options)
- [How it works](#how-it-works)
- [Performance](#performance)
- [Differences to Gatsby's plugins](#differences-to-gatsbys-plugins)

## Installation

Requirements: goatly, Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or Bun 1.4. Add it next to
goatly:

```json
{
  "dependencies": {
    "gatsby": "npm:goatly@^0.6.0",
    "@goatly/image": "^0.6.0"
  }
}
```

On these platforms that is all: the package comes with the addon prebuilt (Node-API: one addon for
every Node.js version and Bun), and with libvips through an optional dependency,
[sharp](https://sharp.pixelplumbing.com)'s prebuilt libvips for the platform (libvips 8.18 and the
image libraries, AVIF and MozJPEG included, in one library of about 19 MB). The package managers
install the one for the platform only:

| Platform                                                             | libvips                              |
| -------------------------------------------------------------------- | ------------------------------------ |
| Linux, glibc 2.28 or later, x64 (Ubuntu 20.04+, Debian 10+, RHEL 8+) | `@img/sharp-libvips-linux-x64`       |
| Linux, glibc 2.28 or later, arm64                                    | `@img/sharp-libvips-linux-arm64`     |
| Linux, musl 1.2.5 or later, x64 (Alpine 3.20+)                       | `@img/sharp-libvips-linuxmusl-x64`   |
| Linux, musl 1.2.5 or later, arm64 (Alpine 3.20+)                     | `@img/sharp-libvips-linuxmusl-arm64` |
| macOS 11 or later, arm64 (Apple silicon)                             | `@img/sharp-libvips-darwin-arm64`    |
| macOS 10.15 or later, x64 (Intel)                                    | `@img/sharp-libvips-darwin-x64`      |
| Windows, x64                                                         | `@img/sharp-win32-x64`               |
| Windows, arm64                                                       | `@img/sharp-win32-arm64`             |

These are the systems that libvips runs on, and the addons are built for them (the glibc ones
with zig, for glibc 2.28). The addon looks for that package in `node_modules`: next to
`@goatly/image`, in its own `node_modules`, or one `node_modules` up when `@goatly/image` is nested
in a package's or in an npm workspace's `node_modules` (npm, pnpm, Yarn with
`nodeLinker: node-modules`, Bun, Deno; not Yarn Plug'n'Play). Keep
optional dependencies on (not `npm install --omit=optional`), and install `node_modules` on the
platform that builds the site, not on another one (e.g. not copied from a Mac into a Linux
container). The packages have no install scripts, so the package managers don't need to allow any.

On Windows, the package is sharp's own for the platform: it has libvips (`libvips-42.dll`) next to
sharp's addon, which isn't used (sharp's libvips-only packages for Windows don't say which
platform they are for, so package managers would install them on every platform). Windows has no
rpath: the addon looks for the DLL in the same places itself, and loads it on its first image.

sharp's libvips packages are LGPL-3.0-or-later; the addon links them dynamically, as sharp does
(their source and licences: [sharp-libvips](https://github.com/lovell/sharp-libvips)).

### Building the addon

Elsewhere (other architectures, an older glibc or musl), build the addon
from source in the installed package, and again after a reinstall or an update replaces the
package. It needs [Rust](https://rustup.rs) and the system's libvips 8.15 or later with its
development files, which the addon then links (the machine that builds the site needs libvips, not
its development files):

| System        | libvips                                                                                                                                               |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Debian/Ubuntu | `apt install libvips-dev libheif-plugin-aomenc` (the second: AVIF output on Ubuntu 24.04+)                                                            |
| Alpine        | `apk add vips-dev vips-heif`                                                                                                                          |
| macOS         | `brew install vips pkg-config`                                                                                                                        |
| Windows       | a [libvips build](https://github.com/libvips/build-win64-mxe/releases) (`-dev` archive); set `LIB` to its `lib` directory and put its `bin` on `PATH` |

```bash
node node_modules/@goatly/image/scripts/build-native.mjs           # release build: native/goatly-image.<platform>.node
node node_modules/@goatly/image/scripts/build-native.mjs --debug   # faster to compile, slower images
```

In this repository, where no addon is checked in, it links sharp's libvips package like the
prebuilt addons on the platforms that have one (only Rust needed), and the system's libvips
elsewhere or with `--system-libvips`:

```bash
pnpm --filter @goatly/image build:native
pnpm --filter @goatly/image build:native --system-libvips
```

`GOATLY_IMAGE_NATIVE=/path/to/addon.node` loads an addon from elsewhere. Without an addon for the
platform, the first image fails with a message that says how to build one; without its libvips,
with one that says how to install it.

On macOS and Windows, `--arch x64` or `--arch arm64` cross-compiles for the other architecture.
Install that architecture's libvips package first (`pnpm install --cpu=current,arm64`), and run
`node scripts/build-native.mjs --arch arm64`, not `pnpm build:native`: `pnpm run` installs again
first, without it.

CI builds and tests the prebuilt addons on their platforms, except `win32-arm64-msvc` and
`darwin-x64`: CI cross-compiles those on x64 Windows and an arm64 Mac, and checks only their
headers, as those runners can't load them. The others need no newer glibc or macOS than the table says (and the glibc ones load on
Debian 11), and load with sharp's libvips where npm, pnpm and npm workspaces put it. On pull
requests, CI builds and tests them only when the pull request changes this package (but its
Markdown and benchmarks), the libvips example, the dependencies or the CI workflow, and reuses an
addon built from the same sources by an earlier run; on `develop` it builds them every time. The
Publish workflow builds the published addons without caches. It also tests addons built
from source against the system's libvips on Linux (x64, apt) and
macOS (arm64, Homebrew), but not on Windows.

The libvips crate's bindings are generated on Linux, where C's `long` is 64-bit, and don't compile
for Windows: there, `build-native.mjs` builds with a copy of the locked crates (`cargo vendor`, in
`native/target`) whose bindings have the types of 64-bit Windows (`scripts/libvips-windows.mjs`).
It needs Visual Studio's C++ build tools, as Rust's MSVC toolchain does.

## Usage

**Imports of `gatsby-plugin-image`** (in the site, a theme or another plugin) resolve to this
package, so code written for Gatsby works unchanged: in the site's bundles, and in Node for the
plugins that require it there. For TypeScript, map the name in tsconfig.json:

```json
{
  "compilerOptions": {
    "paths": { "gatsby-plugin-image": ["./node_modules/@goatly/image/types/index.d.ts"] }
  }
}
```

The real gatsby-plugin-image, gatsby-plugin-sharp and gatsby-transformer-sharp must not be in
gatsby-config with it (the build stops if they are: both would define `ImageSharp`). For plugins
that check that they are configured (gatsby-source-contentful looks for gatsby-plugin-image), goatly
lists them as plugins without APIs next to this one.

**`graphql()` types**: goatly types the `GatsbyImageData` scalar with this package's
`IGatsbyImageData` when gatsby-plugin-image isn't installed.

**Plugins that call gatsby-plugin-sharp or gatsby-plugin-image in Node** work unchanged: while
`@goatly/image` is in gatsby-config, goatly loads this package's modules for their `require` and
`import` (its package.json's `goatly.replaces`, see [Compatibility shims](../../docs/compatibility-shims.md#goatlyreplaces)), also when the real packages are
installed (e.g. as gatsby-remark-images' peer dependency):

| They require                         | They get                                                                                                                                                                                                    |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gatsby-plugin-sharp`                | `@goatly/image/sharp`: `fluid`, `fixed`, `resize`/`queueImageResizing`, `base64`, `stats`, `generateImageData`, `getImageSizeAsync`, `getDominantColor`, `traceSVG`, `getPluginOptions`, `setPluginOptions` |
| `gatsby-plugin-sharp/plugin-options` | `@goatly/image/sharp/plugin-options`: `getPluginOptions`, `doMergeDefaults`, `mergeDefaults`, `healOptions`, `createTransformObject`, `removeDefaultValues`, …                                              |
| `gatsby-plugin-image`                | this package (`generateImageData`, `getImageData`, the components…)                                                                                                                                         |
| `gatsby-plugin-image/graphql-utils`  | `@goatly/image/graphql-utils`: `getGatsbyImageResolver`, `getGatsbyImageFieldConfig` and the enum types (for image CDNs)                                                                                    |

The plugin options are those of `@goatly/image` in gatsby-config. Another module of these packages
(or gatsby-transformer-sharp) fails with an error that names it and the plugin that required it,
rather than loading the real package next to this one. Tested with gatsby-remark-images and
gatsby-source-contentful (`test/replaces.e2e.test.ts`). goatly warns when a module loads the real
packages' own code anyway (by their path, say).

**StaticImage** props must be known at build time, as in Gatsby: literals, template literals,
arrays and objects, arithmetic, and `const` variables of the module or the enclosing blocks.
`src` is a path relative to the file, or an `http(s)` URL (downloaded once into
`.cache/caches/@goatly/image`). Other props are left as they are, with a warning.

## Plugin options

The options of gatsby-plugin-sharp and gatsby-transformer-sharp:

| Option                     | Default         |                                                                                                                                                                                                                                  |
| -------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaults`                 |                 | default arguments of `gatsbyImageData` and `StaticImage` (`formats`, `placeholder`, `quality`, `breakpoints`, `backgroundColor`, `transformOptions`, `blurredOptions`, `jpgOptions`, `pngOptions`, `webpOptions`, `avifOptions`) |
| `defaultQuality`           | `50`            |                                                                                                                                                                                                                                  |
| `failOn`                   | `"warning"`     | `"none"`, `"truncated"`, `"error"` or `"warning"`: how invalid an image may be                                                                                                                                                   |
| `failOnError`              | `true`          | `false` is `failOn: "none"`                                                                                                                                                                                                      |
| `stripMetadata`            | `true`          | EXIF, XMP and IPTC are left out                                                                                                                                                                                                  |
| `base64Width`              | `20`            | the width of `fixed` and `fluid`'s base64 placeholders                                                                                                                                                                           |
| `forceBase64Format`        | the image's own | `"png"`, `"jpg"` or `"webp"`                                                                                                                                                                                                     |
| `useMozJpeg`               | `false`         | MozJPEG's settings for JPEGs, when libvips was built with MozJPEG (`GATSBY_JPEG_ENCODER=MOZJPEG` turns it on)                                                                                                                    |
| `checkSupportedExtensions` | `true`          | warn about `childImageSharp` on files that aren't images                                                                                                                                                                         |

`GOATLY_IMAGE_THREADS` sets the number of outputs processed at the same time (default: four per
CPU, as each output's thread mostly waits while libvips' threads decode, resize and encode it).

On Linux with glibc (64-bit), the addon fixes malloc's mmap threshold for the whole process at 1 MiB
(and the trim threshold at twice that) when it starts, so that each image's memory goes back to the
system when the image is done: glibc would raise the mmap threshold to the largest mapped block
freed so far (up to 32 MiB), and the trim threshold to twice that, and keep freed image memory in
the heaps of the threads that processed them. In the benchmarks, peak memory was 39–53% lower that
way in a cold build, in develop and in image processing alone, for 2–5% more CPU time in image
processing alone (and 2% less in a cold build, in runs hours apart)
([BENCHMARKS.md](BENCHMARKS.md#where-the-difference-comes-from)).
`GOATLY_IMAGE_MMAP_THRESHOLD` sets another size in bytes (`0`: glibc's own thresholds). When
glibc's own settings fix the thresholds (`MALLOC_MMAP_THRESHOLD_`, `MALLOC_TRIM_THRESHOLD_`,
`MALLOC_TOP_PAD_`, `MALLOC_MMAP_MAX_` or their `GLIBC_TUNABLES`), the addon leaves malloc as it
is.

The addon reads these variables when it starts: set them in the environment that goatly starts
with (`GOATLY_IMAGE_THREADS=2 goatly build`), not in JavaScript.

## How it works

- **The addon** (`native/`): a napi-rs addon built on the `libvips` crate. Each call decodes the
  source image once and writes all of its outputs (sizes and formats) from it, side by side, on a
  thread pool of its own, not on libuv's (whose threads also do Node's file system work). Each
  output's pipeline runs on one libvips worker, as many outputs run at a time; libvips' own thread
  count (one per CPU) is left for the AV1 encoder, which libvips gives it from 8.16. The outputs
  of a `gatsbyImageData` call, in all of its formats, are one job (gatsby-plugin-sharp makes a job
  per format): the source is decoded once for them, and a job's longest output doesn't leave CPUs
  idle. A JPEG is decoded 2, 4 or 8 times smaller when its largest output is that much smaller
  (libjpeg's shrink-on-load, with sharp's choice of the factor), which skips most of the decoding
  work. libvips' operation cache is off: each image is processed once. Resizing uses
  `vips_thumbnail_image` on the decoded image (images with an embedded ICC profile are converted
  to sRGB, as sharp does), and the savers get sharp's settings: progressive JPEGs with optimized
  Huffman tables, palette PNGs whenever a quality is set, AVIF with 4:4:4 chroma and effort 4.
- **GraphQL** (`gatsby-node`): `ImageSharp` nodes are children of image `File` nodes, as in
  gatsby-transformer-sharp. The resolvers compute the sizes as gatsby-plugin-sharp does (its code,
  ported) and read image sizes and dominant colors once (kept in the plugin cache). The images
  themselves are `createJobV2` jobs (`IMAGE_PROCESSING`, in `gatsby-worker`), so a build waits for
  them, and they run in the query workers too.
- **develop**: images are processed when the browser first requests them (like gatsby-plugin-sharp:
  not on CI, unless `GATSBY_ENABLE_LAZY_IMAGES_IN_CI` is set).
- **StaticImage**: a Vite transform (instead of gatsby-plugin-image's Babel plugin) parses each
  module that imports `StaticImage` with oxc, evaluates the props, processes the images and adds
  the image data as a prop. In a build this runs in the bundler's process, which processes the
  images there and then.
- **The components**: a port of gatsby-plugin-image's. The browser's `GatsbyImage` renders the
  image outside React after hydration, as gatsby-plugin-image does, but without loading
  `react-dom/server` in the browser (a small HTML serializer instead).

## Install size and dependencies

What npm installs, on Linux x64 (npm 10, December 2026; without the peer dependencies, goatly and
React, which a site has anyway):

|                        | gatsby-plugin-image, gatsby-plugin-sharp and gatsby-transformer-sharp | the same, with sharp overridden to `^0.35.6` |    @goatly/image |
| ---------------------- | --------------------------------------------------------------------: | -------------------------------------------: | ---------------: |
| packages               |                                                                   205 |                                          166 |            **4** |
| size of `node_modules` |                  59 MB, and 23 MB of libvips at install (about 82 MB) |                                        77 MB |  **about 24 MB** |
| install script         |     sharp 0.32's: downloads libvips, or compiles against the system's |                                         none |         **none** |
| `npm audit`            |                                                9 (6 high, 3 moderate) |                                   7 moderate |            **0** |
| libvips                |                                                 8.14.5 (sharp 0.32.6) |                        8.18.8 (sharp 0.35.6) | 8.18.8 (sharp's) |

- The three plugins ask for sharp `^0.32.6`, whose libvips, libheif and librsvg have security
  advisories (fixed in sharp 0.35.0–0.35.5): those are the high ones. An override of sharp in the
  site's `package.json` removes them, but not the moderate ones, which come from
  gatsby-core-utils (its file-type) and so reach all three plugins.
- `@goatly/image` depends on magic-string (and its one dependency) and, as an optional dependency
  for the platform, sharp's prebuilt libvips (17–20 MB): the same libvips as sharp 0.35.6, without
  sharp, Gatsby's utility packages or an install script. Its own package holds the prebuilt addons
  of all eight platforms, 0.6–0.7 MB each and about 5 MB together.

## Performance

Compared with gatsby-plugin-image, gatsby-plugin-sharp and gatsby-transformer-sharp on sharp
0.35.6 (the same libvips), in [BENCHMARKS.md](BENCHMARKS.md). With the prebuilt addon, on the
same goatly site (100 generated camera-sized photos and 4 small ones, 16 outputs per photo in
JPEG, WebP and AVIF), on 4 CPUs, median of 3 runs ([Summary](BENCHMARKS.md#summary)):

|                                                 | gatsby-plugin-image |       @goatly/image |
| ----------------------------------------------- | ------------------: | ------------------: |
| cold build, Node                                |             220.4 s | **185.3 s** (1.19×) |
| … on Bun                                        |             209.1 s | **185.4 s** (1.13×) |
| … without AVIF                                  |              35.0 s |  **33.3 s** (1.05×) |
| … peak memory, Node                             |             1675 MB |   **905 MB** (−46%) |
| … on Bun                                        |              976 MB |    **893 MB** (−9%) |
| warm build                                      |               2.0 s |           **1.3 s** |
| develop: an image's first request (six at once) |             3100 ms | **2168 ms** (1.43×) |
| … without AVIF (a WebP)                         |              193 ms |  **161 ms** (1.20×) |
| develop, peak memory                            |             1249 MB |   **749 MB** (−40%) |

It uses 10–15% less CPU time. Much of the memory difference on Node is malloc's thresholds (see
[Plugin options](#plugin-options)), which gatsby-plugin-sharp can get from environment variables.
JPEGs and WebPs have the same quality as sharp's at about the same size; AVIFs are 4% smaller, at
a 0.07 dB lower PSNR.

Most of the time goes to encoding AVIF. The AVIF encoder bundled with sharp's libvips (libheif
1.23, aom 3.15) is slower than Ubuntu 24.04's (libheif 1.17, aom 3.8): an addon built against
Ubuntu's libvips (`node scripts/build-native.mjs --system-libvips`) encoded the AVIFs of develop's
benchmark about 25% faster, with 6% smaller files and about the same quality.

## Differences to Gatsby's plugins

- The generated files have other names (`/static/<content digest>/<10 hex digits>/<name>.<ext>`):
  the digest covers the libvips operation.
- Output bytes differ a little from sharp's. On the benchmark's photos, JPEGs and WebPs are sharp's,
  byte for byte, when a job has one output (as in develop), and so is the largest output of each
  job. A job's smaller outputs are resized from the image decoded for its largest one, and differ a
  little: within 2% of sharp's size for JPEG and about 5% for WebP (mostly larger), with the same or
  a slightly higher PSNR and SSIM. AVIF files depend on the libheif and aom versions of the libvips the
  addon uses: the prebuilt addons use sharp's. With Ubuntu 24.04's (libheif 1.17, aom 3.8), the same pixels and `quality` give files
  about 11% smaller in all than sharp's (libheif 1.23, aom 3.15; larger at 150 px), with a slightly
  lower PSNR and SSIM (see [BENCHMARKS.md](BENCHMARKS.md#output-size-and-quality)).
- Sizes are those of the upright image (EXIF orientation applied), also for `original`.
- `jpgOptions.progressive: false` and `avifOptions.lossless` / `speed` are applied (gatsby-plugin-sharp
  ignored them in `gatsbyImageData`).
- `TRACED_SVG` placeholders are dominant color placeholders, and `tracedSVG` fields hold the
  base64 placeholder, as in gatsby-plugin-sharp 5.
- MozJPEG is only used when libvips was built with it: sharp's libvips, which the prebuilt addons
  use, is; a system's libvips (an addon built from source) may not be.
- No `sharp` dependency: nothing is downloaded at install time.
- **sharp in the same process**: plugins may still load sharp themselves (gatsby-plugin-manifest,
  gatsby-plugin-utils' RemoteFile `resize`, e.g. with gatsby-source-contentful). With the prebuilt
  addons that works: tested with sharp 0.35.6, which uses the same libvips, and sharp 0.32.6 with
  its own (8.14.5), in either order. An addon built from source against the system's libvips
  crashes the process (a GLib type error, then a segmentation fault) when such a sharp is loaded
  after it, as two libvips with their own GLib can't share it; use the prebuilt addon there.
