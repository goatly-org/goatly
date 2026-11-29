/**
 * `require("gatsby/dist/utils/get-cache")`: Gatsby's per-plugin cache factory. gatsby-plugin-utils'
 * remote file polyfill (the `RemoteFile` resolvers and their IMAGE_CDN jobs, used by
 * gatsby-source-contentful and other source plugins with remote assets) imports it from the
 * site's root to keep its placeholders and transformed images in the cache named "gatsby".
 */
export { getCache } from "../cache"
