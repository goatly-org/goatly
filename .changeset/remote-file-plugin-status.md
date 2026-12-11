---
"goatly": minor
---

Support source plugins that use gatsby-plugin-utils' `RemoteFile` polyfill or keep sync state with `setPluginStatus`, tested with gatsby-source-contentful 8. goatly no longer reports the Image CDN feature it doesn't have, so these plugins define the `RemoteFile` type themselves and process `resize`, `gatsbyImage` and `publicUrl` locally: `createJobV2` now runs the gatsby-worker in the plugin directory a job names. What plugins set with `setPluginStatus` is kept between builds, so cached builds sync incrementally and remove deleted content. New shims for Gatsby's internal `gatsby/dist/datastore` and `gatsby/dist/utils/get-cache` modules.
