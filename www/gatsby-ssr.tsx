import type { CSSProperties } from "react"
import type { GatsbySSR } from "goatly"
import { DEFAULT_DESIGN, DESIGNS } from "./src/components/design-picker"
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

/**
 * TEMPORARY, while the redesign is being chosen (see components/design-picker.tsx): picks the design
 * before the first paint. `?design=b` selects one and the tab remembers it.
 */
const DESIGN_SCRIPT = `try{var k=${JSON.stringify(DESIGNS.map((design) => design.id))},d=new URLSearchParams(location.search).get("design");if(k.indexOf(d)<0)d=sessionStorage.getItem("design");if(k.indexOf(d)>=0){sessionStorage.setItem("design",d);document.documentElement.setAttribute("data-design",d)}}catch(e){}`

export const onRenderBody: GatsbySSR["onRenderBody"] = ({
  setHtmlAttributes,
  setHeadComponents,
}) => {
  const htmlAttributes = {
    lang: "en",
    // TEMPORARY: the design under review (styles/designs), unless the script in <head> picks another
    "data-design": DEFAULT_DESIGN,
    // read by the scroll-driven climb in global.css
    style: { "--climb-distance": `${CLIMB_DISTANCE}px` } as CSSProperties,
  }
  setHtmlAttributes(htmlAttributes)
  setHeadComponents([
    <script key="head" dangerouslySetInnerHTML={{ __html: HEAD_SCRIPT }} />,
    <script key="design" dangerouslySetInnerHTML={{ __html: DESIGN_SCRIPT }} />,
  ])
}
