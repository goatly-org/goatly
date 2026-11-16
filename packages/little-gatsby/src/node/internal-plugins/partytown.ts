import { store } from "../redux"
import type { InternalPluginDefinition } from "../plugins/load-plugins"
import { isProxiedUrlAllowed, partytownRedirects } from "../partytown"

/**
 * `partytown`: like Gatsby's internal plugin, creates a status 200 redirect (rewrite) for
 * every URL in `partytownProxiedURLs`, so hosting adapters can proxy off-main-thread scripts.
 * (`little-gatsby develop` and `little-gatsby serve` proxy those URLs themselves.)
 */
export function createPartytownPlugin(): InternalPluginDefinition {
  return {
    name: "partytown",
    resolve: "partytown",
    module: {
      onPreBootstrap({ reporter }: any) {
        const { partytownProxiedURLs = [] } = store.getState().config
        for (const url of partytownProxiedURLs) {
          if (!isProxiedUrlAllowed(url, [url]))
            reporter.warn(
              `"partytownProxiedURLs" contains "${url}", which is not an absolute http(s) URL – it is ignored.`,
            )
        }
      },
      createPages({ actions }: any) {
        const { partytownProxiedURLs = [] } = store.getState().config
        for (const redirect of partytownRedirects(partytownProxiedURLs))
          actions.createRedirect(redirect)
      },
    },
  }
}
