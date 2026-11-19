import type { GatsbyBrowser } from "gatsby"
import { MARKER } from "./marker"

export const onClientEntry: GatsbyBrowser["onClientEntry"] = () => {
  document.documentElement.dataset.tsPluginBrowser = MARKER as string
}

export const onInitialClientRender: GatsbyBrowser["onInitialClientRender"] = () => {
  ;(window as Window & { __initialClientRender?: boolean }).__initialClientRender = true
}
