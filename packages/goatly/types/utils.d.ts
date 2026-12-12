// `goatly/utils` (`gatsby/utils`): Gatsby's has createContentDigest only
export { createContentDigest, createNodeId } from "./node.js"

/** Turns the backslashes of a Windows path into slashes (extended-length paths, `\\?\…`, unchanged). */
export declare function slash(path: string): string
