import type { GatsbyBrowser } from "gatsby"
import Layout from "./src/components/layout"
import "./src/styles/global.css"

export const wrapPageElement: GatsbyBrowser["wrapPageElement"] = ({ element }) => (
  <Layout>{element}</Layout>
)

const isGoat = (pathname?: string) => !!pathname?.startsWith("/goats/")

/**
 * goatly's Browser API: runs when a navigation starts a view transition, before the browser
 * captures the old page. From one goat to another, the page slides (the "goat-to-goat" type in
 * global.css) instead of morphing the pictures.
 */
export const onViewTransition: GatsbyBrowser["onViewTransition"] = ({
  viewTransition,
  location,
  prevLocation,
}) => {
  if (isGoat(location.pathname) && isGoat(prevLocation?.pathname))
    viewTransition.types.add("goat-to-goat")
}
