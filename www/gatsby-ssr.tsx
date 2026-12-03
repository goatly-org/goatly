import type { CSSProperties } from "react"
import type { GatsbySSR } from "goatly"
import Layout, { CLIMB_DISTANCE } from "./src/components/layout"
import "./src/styles/global.css"

export const wrapPageElement: GatsbySSR["wrapPageElement"] = ({ element, props }) => (
  <Layout pathname={props.location.pathname}>{element}</Layout>
)

/**
 * Before the first paint: on a reload or back/forward navigation the browser restores the scroll
 * position, maybe halfway through the climb, so the hero goat skips its hat drop (global.css).
 */
const RESTORED_SCRIPT = `try{var n=performance.getEntriesByType("navigation")[0];if(n&&n.type!=="navigate")document.documentElement.classList.add("is-restored")}catch(e){}`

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
    <script key="restored" dangerouslySetInnerHTML={{ __html: RESTORED_SCRIPT }} />,
  ])
}
