import type { GatsbySSR } from "gatsby"
import { DeferredRoot, PageWrapper, RootWrapper } from "./src/wrappers"

// like gatsby-plugin-styled-components: per-page state keyed by the pathname wrapRootElement gets,
// read back in onRenderBody (Gatsby passes the page path to both, also for matchPath pages)
const wrappedPathnames = new Set<string>()

export const wrapRootElement: GatsbySSR["wrapRootElement"] = ({ element, pathname }) => {
  wrappedPathnames.add(pathname)
  return (
    <RootWrapper>
      {pathname === "/deferred-root/" ? <DeferredRoot>{element}</DeferredRoot> : element}
    </RootWrapper>
  )
}

export const wrapPageElement: GatsbySSR["wrapPageElement"] = ({ element, props }) => (
  <PageWrapper path={props.location.pathname}>{element}</PageWrapper>
)

export const onRenderBody: GatsbySSR["onRenderBody"] = ({
  pathname,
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
    ...(wrappedPathnames.delete(pathname)
      ? [<meta key="w" name="wrap-root-pathname" content={pathname} />]
      : []),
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
