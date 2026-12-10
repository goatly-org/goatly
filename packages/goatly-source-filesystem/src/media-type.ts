import mime from "mime"

/**
 * gatsby-source-filesystem looks media types up with mime 3; mime 4 gives these extensions other
 * ones. Transformers and queries select files by their media type, so these keep mime 3's.
 * Extensions only mime 4 knows get its type (mime 3: none, so `application/octet-stream`).
 */
const MIME_3: Record<string, string> = {
  aac: "audio/x-aac",
  asc: "application/pgp-signature",
  es: "application/ecmascript",
  fdf: "application/vnd.fdf",
  hsj2: "image/hsj2",
  jpgm: "video/jpm",
  js: "application/javascript",
  mjs: "application/javascript",
  mpp: "application/vnd.ms-project",
  mts: "model/vnd.mts",
  prc: "application/x-mobipocket-ebook",
  sql: "application/x-sql",
  xfdf: "application/vnd.adobe.xfdf",
}

/** the media type of a File node, from its extension as `path.parse` gives it (`.md`, or `""`) */
export function mediaType(ext: string): string {
  const key = ext.slice(1).toLowerCase()
  if (!key) return "application/octet-stream"
  return (
    (Object.hasOwn(MIME_3, key) ? MIME_3[key] : mime.getType(key)) ?? "application/octet-stream"
  )
}
