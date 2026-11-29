import fs from "node:fs"

/**
 * Retries of file operations that Windows fails transiently (graceful-fs style).
 *
 * On Windows, replacing or removing a file fails with EPERM, EACCES or EBUSY while another
 * handle has it open without delete sharing (antivirus, the search indexer, a reader on a file
 * system without POSIX delete semantics), and a name stays taken ("delete pending") until the last
 * handle of a removed file closes. These go away within a moment, so the operation is retried with
 * backoff for about 1.5 s before the error is thrown. On other platforms it is the plain call.
 */

/** the errors Windows gives while another handle holds the file */
const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY"])

export interface RetryOptions {
  /** the platform whose behaviour to follow (tests pass one in) */
  platform?: NodeJS.Platform
  /** how long to keep retrying, in milliseconds */
  totalMs?: number
}

const DEFAULT_TOTAL_MS = 1500
const FIRST_DELAY_MS = 5
const MAX_DELAY_MS = 200

/** whether `e` is an error a retry can get past */
export const isTransientFsError = (e: unknown) =>
  typeof e === "object" && e !== null && TRANSIENT.has((e as NodeJS.ErrnoException).code ?? "")

/** the delays between attempts: doubling, capped, adding up to at most `totalMs` */
export function retryDelays(totalMs = DEFAULT_TOTAL_MS): number[] {
  const delays: number[] = []
  let sum = 0
  for (let d = FIRST_DELAY_MS; sum + Math.min(d, MAX_DELAY_MS) <= totalMs; d *= 2) {
    delays.push(Math.min(d, MAX_DELAY_MS))
    sum += delays.at(-1)!
  }
  return delays
}

const shouldRetry = (options: RetryOptions) => (options.platform ?? process.platform) === "win32"

let sleeper: Int32Array | undefined
/** blocks the thread (main thread included) for `ms` milliseconds */
function sleepSync(ms: number) {
  sleeper ??= new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(sleeper, 0, 0, ms)
}

/** runs `op`, on Windows again after a transient error until about `totalMs` passed */
export function retrySync<T>(op: () => T, options: RetryOptions = {}): T {
  if (!shouldRetry(options)) return op()
  for (const delay of retryDelays(options.totalMs)) {
    try {
      return op()
    } catch (e) {
      if (!isTransientFsError(e)) throw e
    }
    sleepSync(delay)
  }
  return op()
}

/** the async variant of `retrySync` */
export async function retryAsync<T>(op: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  if (!shouldRetry(options)) return op()
  for (const delay of retryDelays(options.totalMs)) {
    try {
      return await op()
    } catch (e) {
      if (!isTransientFsError(e)) throw e
    }
    await new Promise((resolve) => setTimeout(resolve, delay))
  }
  return op()
}

/** `fs.renameSync`, retried on Windows while the target (or source) is held open */
export function renameSync(from: string, to: string, options?: RetryOptions) {
  retrySync(() => fs.renameSync(from, to), options)
}

/** `fs.promises.rename`, retried on Windows while the target (or source) is held open */
export function rename(from: string, to: string, options?: RetryOptions): Promise<void> {
  return retryAsync(() => fs.promises.rename(from, to), options)
}
