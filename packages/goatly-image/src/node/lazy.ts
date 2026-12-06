import fs from "node:fs"
import path from "node:path"
import type { NativeOperation, NativeOptions } from "./native"
import { runImageJob, type ImageJob } from "./processing"

interface LazyEntry {
  inputPath: string
  outputDir: string
  operation: NativeOperation
  options: NativeOptions
}

interface CacheLike {
  get(key: string): Promise<any>
  set(key: string, value: unknown): Promise<unknown>
}

const slash = (p: string) => p.replace(/\\/g, `/`)

/**
 * Develop: images are processed when the browser requests them, not when a query or a
 * StaticImage asks for them (like gatsby-plugin-sharp's lazy images). The outputs are kept in the
 * plugin cache by URL too, for queries whose results were kept from an earlier run.
 */
export class LazyImages {
  private pending = new Map<string, LazyEntry>()
  private inFlight = new Map<string, Promise<void>>()

  constructor(
    private readonly publicDir: string,
    private readonly cache?: CacheLike,
  ) {}

  /** the URL path (below public/) of an output of a job */
  url(outputDir: string, outputPath: string): string {
    return `/${slash(path.relative(this.publicDir, path.join(outputDir, outputPath)))}`
  }

  register(job: ImageJob): void {
    for (const operation of job.operations) {
      const file = path.join(job.outputDir, operation.outputPath!)
      if (fs.existsSync(file)) continue
      const url = this.url(job.outputDir, operation.outputPath!)
      if (this.pending.has(url)) continue
      const entry: LazyEntry = {
        inputPath: job.inputPath,
        outputDir: job.outputDir,
        operation,
        options: job.options,
      }
      this.pending.set(url, entry)
      void this.cache?.set(`lazy-${url}`, entry)
    }
  }

  /**
   * Writes the image at `url` (a decoded URL path, e.g. /static/…/photo.jpg) when it is one of
   * the registered outputs; returns its file, or undefined when it isn't one
   */
  async process(url: string): Promise<string | undefined> {
    const entry: LazyEntry | undefined =
      this.pending.get(url) ?? (await this.cache?.get(`lazy-${url}`))
    if (!entry?.operation?.outputPath) return undefined
    let promise = this.inFlight.get(url)
    if (!promise) {
      promise = runImageJob({
        inputPath: entry.inputPath,
        outputDir: entry.outputDir,
        operations: [entry.operation],
        options: entry.options,
      }).finally(() => this.inFlight.delete(url))
      this.inFlight.set(url, promise)
    }
    await promise
    this.pending.delete(url)
    return path.join(entry.outputDir, entry.operation.outputPath)
  }
}

/** like gatsby-plugin-sharp: in develop, except on CI (unless GATSBY_ENABLE_LAZY_IMAGES_IN_CI) */
export function lazyImagesEnabled(): boolean {
  const external =
    process.env.ENABLE_GATSBY_EXTERNAL_JOBS === `true` ||
    process.env.ENABLE_GATSBY_EXTERNAL_JOBS === `1`
  const ci = !!process.env.CI && process.env.CI !== `false`
  return (
    process.env.gatsby_executing_command === `develop` &&
    (!ci || !!process.env.GATSBY_ENABLE_LAZY_IMAGES_IN_CI) &&
    !external
  )
}
