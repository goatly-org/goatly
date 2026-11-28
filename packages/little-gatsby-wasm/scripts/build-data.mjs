#!/usr/bin/env node
// Builds crates/lg-data for wasm32-wasip1-threads (one shared memory for the main thread and every
// query worker) and copies it to dist/lg-data.wasm – the file little-gatsby loads for
// LITTLE_GATSBY_WASM_DATA (see ../../../crates/lg-data/README.md).
//   node scripts/build-data.mjs
//
// The module imports its memory (env.memory, shared, max 4 GiB) and env.lg_pread, and exports the
// thread-setup globals the JS loader needs (src/data.mjs): __stack_pointer (set per worker to its
// own stack), __tls_base / __wasm_init_tls / __tls_size / __tls_align (a TLS block per worker) and
// __heap_base – the link flags of build-shared.mjs.
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

const here = import.meta.dirname
const crates = path.join(here, "../../../crates")
const dist = path.join(here, "../dist")
const name = "lg-data"
const target = "wasm32-wasip1-threads"
const targetDir = path.join(crates, "target", `${name}-shared`)
fs.mkdirSync(dist, { recursive: true })

const linkArgs = [
  "--import-memory",
  "--shared-memory",
  "--max-memory=4294967296",
  "--export=__stack_pointer",
  "--export=__tls_base",
  "--export=__tls_size",
  "--export=__tls_align",
  "--export=__wasm_init_tls",
  "--export=__heap_base",
]
const rustflags = [
  "-C",
  "target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128,+sign-ext,+nontrapping-fptoint",
  ...linkArgs.flatMap((a) => ["-C", `link-arg=${a}`]),
].join("\x1f")

execFileSync(
  "cargo",
  ["build", "--release", "--target", target, "-p", name, "--target-dir", targetDir],
  {
    cwd: crates,
    stdio: "inherit",
    // (CARGO_ENCODED_RUSTFLAGS: flags with spaces/commas survive; replaces config rustflags)
    env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: rustflags },
  },
)
const file = path.join(targetDir, target, "release", `${name.replaceAll("-", "_")}.wasm`)
const out = path.join(dist, `${name}.wasm`)
fs.copyFileSync(file, out)
console.log(`${name}.wasm ${(fs.statSync(file).size / 1024).toFixed(0)} KB`)
