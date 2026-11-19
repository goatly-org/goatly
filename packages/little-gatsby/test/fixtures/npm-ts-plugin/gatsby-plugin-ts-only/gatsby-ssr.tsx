import type { GatsbySSR } from "gatsby"
import { MARKER } from "./marker"

export const onRenderBody: GatsbySSR["onRenderBody"] = ({ setHeadComponents }) => {
  setHeadComponents([
    <meta key="ts-plugin" name="ts-plugin-ssr" content={MARKER satisfies string} />,
  ])
}
