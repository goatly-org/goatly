import type { CSSProperties } from "react"
import type { GatsbySSR } from "goatly"
import Layout, { CLIMB_DISTANCE } from "./src/components/layout"
import "./src/styles/global.css"

export const wrapPageElement: GatsbySSR["wrapPageElement"] = ({ element, props }) => (
  <Layout pathname={props.location.pathname}>{element}</Layout>
)

/**
 * Runs in <head>, before the first paint:
 *
 * - The goatly runtime (like Gatsby) sets `history.scrollRestoration = "manual"` and restores the
 *   scroll position itself after hydration, so a reload first paints the top of the page and then
 *   jumps. The setting sticks to the history entry, so it is set back to "auto" here and when the
 *   page is left: the browser then restores the position natively while loading. The runtime's own
 *   restore after hydration goes to the same position (it saves it on every scroll), so nothing moves.
 * - On a reload or back/forward navigation the scroll position may be halfway through the climb, so
 *   the hero goat skips its hat drop (global.css).
 */
const HEAD_SCRIPT = `try{var h=history,a=function(){h.scrollRestoration="auto"};a();addEventListener("pagehide",a);var n=performance.getEntriesByType("navigation")[0];if(n&&n.type!=="navigate")document.documentElement.classList.add("is-restored")}catch(e){}`

export const onRenderBody: GatsbySSR["onRenderBody"] = ({
  setHtmlAttributes,
  setHeadComponents,
}) => {
  setHtmlAttributes({
    lang: "en",
    // read by the scroll-driven climb in global.css
    style: { "--climb-distance": `${CLIMB_DISTANCE}px` } as CSSProperties,
  })
  setHeadComponents([<script key="head" dangerouslySetInnerHTML={{ __html: HEAD_SCRIPT }} />])
}
