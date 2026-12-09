---
"goatly": minor
---

Support gatsby-source-contentful 8: shims for Gatsby's internal `gatsby/dist/datastore` and `gatsby/dist/utils/get-cache` modules, image jobs sent with an explicit plugin `resolve`, and `setPluginStatus` kept across builds, so cached builds sync incrementally and remove deleted entries. goatly no longer reports the Image CDN feature it doesn't have, so source plugins using gatsby-plugin-utils' `RemoteFile` polyfill now define that type themselves.
