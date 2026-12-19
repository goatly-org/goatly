// `gatsby-link` in a component that Astro renders: its default export is `Link`
import "./location"
import { Link } from "goatly/runtime/link"

export { Link, navigate, withPrefix, withAssetPrefix, parsePath } from "goatly/runtime/link"
export default Link
