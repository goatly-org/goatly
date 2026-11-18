// Typecheck every project with tsrs in parallel. Faster than `pnpm -r typecheck`,
// which runs pnpm per package and limits concurrency. Output is printed per project
// once it finishes, so diagnostics from different projects don't interleave.
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const projects = [
  "packages/little-gatsby",
  "packages/little-gatsby-datastore-sqlite",
  "packages/little-gatsby/test/fixtures/react18",
]
const bin = fileURLToPath(new URL("../node_modules/tsrs/bin/tsrs", import.meta.url))

function check(project) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, "--noEmit", "-p", project], { cwd: root })
    let output = ""
    child.stdout.on("data", (chunk) => (output += chunk))
    child.stderr.on("data", (chunk) => (output += chunk))
    child.on("error", (error) => resolve({ project, code: 1, output: String(error) }))
    child.on("close", (code) => resolve({ project, code: code ?? 1, output }))
  })
}

const results = await Promise.all(projects.map(check))
let failed = false
for (const { project, code, output } of results) {
  if (code === 0) continue
  failed = true
  console.error(`✗ ${project}`)
  process.stderr.write(output.endsWith("\n") || !output ? output : `${output}\n`)
}
if (!failed) console.log(`✓ ${projects.length} projects typecheck`)
process.exitCode = failed ? 1 : 0
