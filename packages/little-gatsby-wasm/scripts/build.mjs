#!/usr/bin/env node
// Builds the spike crates for wasm32-unknown-unknown and copies the .wasm files to dist/.
//   node scripts/build.mjs [crate...]   (default: every crate with a cdylib)
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

const here = import.meta.dirname
const crates = path.join(here, "../../../crates")
const dist = path.join(here, "../dist")
const all = ["lg-runtime", "lg-node-index", "lg-columns", "lg-incremental", "lg-hash"]
const names = process.argv.slice(2).length ? process.argv.slice(2) : all
fs.mkdirSync(dist, { recursive: true })
for (const name of names) {
  // (one target dir per crate: crates can be built in parallel without waiting for a lock)
  const targetDir = path.join(crates, "target", name)
  execFileSync(
    "cargo",
    [
      "build",
      "--release",
      "--target",
      "wasm32-unknown-unknown",
      "-p",
      name,
      "--target-dir",
      targetDir,
    ],
    { cwd: crates, stdio: "inherit" },
  )
  const file = path.join(
    targetDir,
    "wasm32-unknown-unknown/release",
    `${name.replaceAll("-", "_")}.wasm`,
  )
  fs.copyFileSync(file, path.join(dist, `${name}.wasm`))
  console.log(`${name}.wasm ${(fs.statSync(file).size / 1024).toFixed(0)} KB`)
}
