import type { GatsbySSR } from "gatsby"
import { PageWrapper, RootWrapper } from "./src/wrappers"

export const wrapRootElement: GatsbySSR["wrapRootElement"] = ({ element }) => (
  <RootWrapper>{element}</RootWrapper>
)

export const wrapPageElement: GatsbySSR["wrapPageElement"] = ({ element, props }) => (
  <PageWrapper path={props.location.pathname}>{element}</PageWrapper>
)

export const onRenderBody: GatsbySSR["onRenderBody"] = ({
  setHtmlAttributes,
  setBodyAttributes,
  setHeadComponents,
  setPreBodyComponents,
  setPostBodyComponents,
}) => {
  setHtmlAttributes({ lang: "en" })
  setBodyAttributes({ "data-ssr-body": "yes" } as any)
  setHeadComponents([
    <link key="icon" rel="icon" href="/icon.svg" />,
    <meta key="m" name="from-ssr" content="onRenderBody" />,
    // text children of a script in html.js: written as source text
    <script key="ssr-json" id="ssr-json" type="application/json">
      {JSON.stringify({ from: "onRenderBody", q: "a&b" })}
    </script>,
  ])
  setPreBodyComponents([<div key="pre" id="pre-body" />])
  setPostBodyComponents([
    <script
      key="probe"
      id="hydration-probe"
      dangerouslySetInnerHTML={{ __html: 'window.__ssrNode=document.getElementById("ssr-marker")' }}
    />,
  ])
}
