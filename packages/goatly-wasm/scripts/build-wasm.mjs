#!/usr/bin/env node
// Compiles the crate (../crate) for wasm32-wasip1-threads and copies it to dist/goatly-engine.wasm.
//   node scripts/build-wasm.mjs            (part of `pnpm build`)
//   node scripts/build-wasm.mjs --check    (fails when dist/goatly-engine.wasm is missing: before packing)
//
// The module imports a shared memory (engines of several threads can run on one, see
// crate/src/threads.rs), goatly.host_call / goatly.host_read (the calls into JS, src/engine.ts)
// and a few WASI functions Rust's standard library links (src/engine.ts answers them).
//
// goatly runs every GraphQL query in this module. Without cargo or the wasm32-wasip1-threads
// target it is not built: a warning, and goatly can't run queries until it is (the published
// package ships it). In CI (CI=true), or with GOATLY_WASM_REQUIRED=1, that fails the build instead.
import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawnSync } from "node:child_process"

const root = path.join(import.meta.dirname, "..")
const crate = path.join(root, "crate")
const out = path.join(root, "dist", "goatly-engine.wasm")
const target = "wasm32-wasip1-threads"

if (process.argv.includes("--check")) {
  if (!fs.existsSync(out)) {
    console.error(`${path.relative(process.cwd(), out)} is missing: run the build with Rust first`)
    process.exit(1)
  }
  process.exit(0)
}

const required =
  process.env.GOATLY_WASM_REQUIRED === "1" ||
  (!!process.env.CI && process.env.CI !== "false" && process.env.CI !== "0")

function missing(why) {
  const message = `goatly-engine.wasm not built: ${why}. goatly can't run GraphQL queries without it. Install Rust (https://rustup.rs) and \`rustup target add ${target}\`.`
  if (required) {
    console.error(message)
    process.exit(1)
  }
  console.warn(`warning: ${message}`)
  process.exit(0)
}

const cargo = spawnSync("cargo", ["--version"], { encoding: "utf8" })
if (cargo.error || cargo.status !== 0) missing("cargo was not found")
const rustc = spawnSync("rustc", ["--print", "sysroot"], { encoding: "utf8" })
if (rustc.status === 0 && !fs.existsSync(path.join(rustc.stdout.trim(), "lib", "rustlib", target)))
  missing(`the ${target} target is not installed`)

// The module imports its memory (env.memory: shared, at most 4 GiB) and exports the globals a
// thread needs to run on it with a stack and TLS block of its own (src/engine.ts, crate/src/threads.rs).
const linkArgs = [
  "--import-memory",
  "--shared-memory",
  "--max-memory=4294967296",
  "--export=__stack_pointer",
  "--export=__tls_size",
  "--export=__tls_align",
  "--export=__wasm_init_tls",
]
const rustflags = [
  "-C",
  "target-feature=+atomics,+bulk-memory,+mutable-globals,+sign-ext,+nontrapping-fptoint,+simd128",
  ...linkArgs.flatMap((a) => ["-C", `link-arg=${a}`]),
].join("\x1f")

execFileSync("cargo", ["build", "--release", "--locked", "--target", target], {
  cwd: crate,
  stdio: "inherit",
  // (CARGO_ENCODED_RUSTFLAGS: it replaces config rustflags)
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: rustflags },
})
// (where cargo put it: CARGO_TARGET_DIR or a cargo config may move the target directory)
const { target_directory: targetDir } = JSON.parse(
  execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps", "--locked"], {
    cwd: crate,
    encoding: "utf8",
  }),
)
const file = path.join(targetDir, target, "release", "goatly_engine.wasm")
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.rmSync(path.join(root, "dist", "goatly-data.wasm"), { force: true })
fs.copyFileSync(file, out)
console.log(`dist/goatly-engine.wasm: ${(fs.statSync(out).size / 1024).toFixed(0)} KB`)
