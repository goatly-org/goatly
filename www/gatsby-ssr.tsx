import type { CSSProperties } from "react"
import type { GatsbySSR } from "goatly"
import archivoLatin from "@fontsource-variable/archivo/files/archivo-latin-standard-normal.woff2"
import Layout, { CLIMB_DISTANCE } from "./src/components/layout"
import "./src/styles/global.css"

export const wrapPageElement: GatsbySSR["wrapPageElement"] = ({ element, props }) => (
  <Layout pathname={props.location.pathname}>{element}</Layout>
)

/**
 * Runs in <head>, before the first paint: on a reload or back/forward navigation the scroll position
 * may be halfway through the climb, so the hero goat skips its hat drop (global.css).
 */
const HEAD_SCRIPT = `try{var n=performance.getEntriesByType("navigation")[0];if(n&&n.type!=="navigate")document.documentElement.classList.add("is-restored")}catch(e){}`

export const onRenderBody: GatsbySSR["onRenderBody"] = ({
  setHtmlAttributes,
  setHeadComponents,
}) => {
  setHtmlAttributes({
    lang: "en",
    // read by the scroll-driven climb in global.css
    style: { "--climb-distance": `${CLIMB_DISTANCE}px` } as CSSProperties,
  })
  setHeadComponents([
    <script key="head" dangerouslySetInnerHTML={{ __html: HEAD_SCRIPT }} />,
    // The Latin file of Archivo (global.css), fetched together with the stylesheet rather than once
    // the page is laid out: the headlines are set in it from the first paint more often, instead
    // of in its fallback
    <link
      key="archivo"
      rel="preload"
      href={archivoLatin}
      as="font"
      type="font/woff2"
      crossOrigin="anonymous"
    />,
  ])
}
