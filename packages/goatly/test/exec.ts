import { spawnSync, type SpawnSyncOptions } from "node:child_process"

/**
 * Runs a process like `execFileSync` and returns its stdout, but keeps what the process prints to
 * stderr with the test: through `console.error`, which Vitest attributes to the test and shows when
 * the test fails (silent: "passed-only" in vitest.config.ts), also when the process succeeded and
 * the test fails on its output. (`execFileSync` without `stdio` copies stderr into the output of
 * every run; with `stdio`, it keeps stderr only in the error it throws when the process fails.)
 * Throws when the process fails, with its stderr and stdout in the message, and as properties of
 * the error with its status and signal (as execFileSync's error has them).
 */
export function execFile(
  file: string,
  args: readonly string[],
  options: Omit<SpawnSyncOptions, "encoding" | "stdio"> = {},
): string {
  const r = spawnSync(file, args, { ...options, encoding: "utf8", stdio: "pipe" })
  if (r.stderr) console.error(r.stderr.replace(/\n$/, ""))
  if (r.error) throw r.error
  if (r.status !== 0) {
    const how = r.signal ? `signal ${r.signal}` : `exit code ${r.status}`
    const message = `Command failed (${how}): ${[file, ...args].join(" ")}\n${r.stderr}${r.stdout}`
    throw Object.assign(new Error(message), {
      status: r.status,
      signal: r.signal,
      stdout: r.stdout,
      stderr: r.stderr,
    })
  }
  return r.stdout
}
