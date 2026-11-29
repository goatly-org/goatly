#!/usr/bin/env node
// Compiles the crate (../crate) for wasm32-wasip1-threads and copies it to dist/goatly-data.wasm.
//   node scripts/build-wasm.mjs            (part of `pnpm build`)
//   node scripts/build-wasm.mjs --check    (fails when dist/goatly-data.wasm is missing: before packing)
//
// The module imports its memory (env.memory: shared, at most 4 GiB) and env.goatly_pread, and exports
// the globals a thread needs to run on that memory with a stack and TLS block of its own
// (src/index.ts): __stack_pointer, __tls_base, __wasm_init_tls, __tls_size, __tls_align,
// __heap_base.
//
// Without cargo or the wasm32-wasip1-threads target the module is not built: a warning, and
// goatly runs every page query in JS. In CI (CI=true), or with GOATLY_WASM_REQUIRED=1,
// that fails the build instead.
import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawnSync } from "node:child_process"

const root = path.join(import.meta.dirname, "..")
const crate = path.join(root, "crate")
const out = path.join(root, "dist", "goatly-data.wasm")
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
  const message = `goatly-data.wasm not built: ${why}. goatly runs the page queries in JS. Install Rust (https://rustup.rs) and \`rustup target add ${target}\`.`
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

execFileSync("cargo", ["build", "--release", "--locked", "--target", target], {
  cwd: crate,
  stdio: "inherit",
  // (CARGO_ENCODED_RUSTFLAGS: flags with spaces or commas survive; it replaces config rustflags)
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: rustflags },
})
// (where cargo put it: CARGO_TARGET_DIR or a cargo config may move the target directory)
const { target_directory: targetDir } = JSON.parse(
  execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps", "--locked"], {
    cwd: crate,
    encoding: "utf8",
  }),
)
const file = path.join(targetDir, target, "release", "goatly_data.wasm")
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.copyFileSync(file, out)
console.log(`dist/goatly-data.wasm: ${(fs.statSync(out).size / 1024).toFixed(0)} KB`)
