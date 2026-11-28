import {
  fileTypeFromBuffer,
  fileTypeFromFile,
  fileTypeFromStream,
  fileTypeFromTokenizer,
  fileTypeStream,
  supportedExtensions,
  supportedMimeTypes,
} from "file-type"

/**
 * `file-type` for gatsby-core-utils and gatsby-source-filesystem (see module-hooks). They are no
 * longer maintained and ask for file-type ^16, whose versions below 21.3.1 have a security
 * advisory. This gives them file-type 21 behind the API of 16 (`fromFile`, `fromBuffer`, …), so
 * the old version is never loaded, whatever their own dependency resolves to.
 *
 * Exported both by name (`require("file-type").fromBuffer`) and as the default export
 * (`import fileType from "file-type"`, Babel's `_interopRequireDefault(require("file-type"))`).
 */
export const fromFile = fileTypeFromFile
export const fromBuffer = fileTypeFromBuffer
export const fromStream = fileTypeFromStream
export const fromTokenizer = fileTypeFromTokenizer
export const stream = fileTypeStream
export const extensions = supportedExtensions
export const mimeTypes = supportedMimeTypes

export {
  fileTypeFromBuffer,
  fileTypeFromFile,
  fileTypeFromStream,
  fileTypeFromTokenizer,
  fileTypeStream,
  supportedExtensions,
  supportedMimeTypes,
}

export default {
  fromFile,
  fromBuffer,
  fromStream,
  fromTokenizer,
  stream,
  extensions,
  mimeTypes,
}
