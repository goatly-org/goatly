---
"goatly": minor
---

Support `gatsby-plugin-offline`. The build no longer stops when the plugin is in gatsby-config: it writes `public/webpack.stats.json` (`assetsByChunkName`, read by the plugin), and names the client entry `app-[hash].js` at the root of `public/` while the plugin is used. Bare imports in files that a plugin copies into its cache directory (the plugin's app shell) resolve from the plugin's package. In the browser, the app shell page shows the page of the URL and keeps the URL, and `getResourceURLsForPathname` returns the page's JS and CSS files with its page data, as in Gatsby, so the service worker serves visited and prefetched pages offline.
