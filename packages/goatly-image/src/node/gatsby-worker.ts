import type { NativeOperation, NativeOptions } from "./native"
import { IMAGE_PROCESSING_JOB_NAME, runImageJob } from "./processing"

export { IMAGE_PROCESSING_JOB_NAME }

/**
 * The job of an image's outputs (see scheduleJob): goatly runs it with createJobV2, in the main
 * thread, as many at once as there are CPUs. The addon works on a thread pool of its own.
 */
export async function IMAGE_PROCESSING({
  inputPaths,
  outputDir,
  args,
}: {
  inputPaths: Array<string | { path: string }>
  outputDir: string
  args: { operations: NativeOperation[]; options: NativeOptions }
}): Promise<void> {
  const input = inputPaths[0]!
  await runImageJob({
    inputPath: typeof input === `string` ? input : input.path,
    outputDir,
    operations: args.operations,
    options: args.options,
  })
}
