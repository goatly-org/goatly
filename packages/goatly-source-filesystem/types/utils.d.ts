/** where a downloaded file goes: `<directory>/<filename><ext>` (gatsby-core-utils' createFilePath) */
export function createFilePath(directory: string, filename: string, ext: string): string

/** the extension of the file of a URL (`.jpg`), or `` */
export function getRemoteFileExtension(url: string): string

/** the name of the file of a URL, without its extension, decoded */
export function getRemoteFileName(url: string): string

declare const _default: {
  createFilePath: typeof createFilePath
  getRemoteFileExtension: typeof getRemoteFileExtension
  getRemoteFileName: typeof getRemoteFileName
}
export default _default
