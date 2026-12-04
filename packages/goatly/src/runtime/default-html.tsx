import type { ReactNode } from "react"

export interface HtmlProps {
  htmlAttributes?: Record<string, unknown>
  headComponents?: ReactNode[]
  bodyAttributes?: Record<string, unknown>
  preBodyComponents?: ReactNode[]
  body: string
  postBodyComponents?: ReactNode[]
}

/** Same markup as Gatsby's default `html.js` */
function HTML(props: HtmlProps) {
  return (
    <html {...(props.htmlAttributes as any)}>
      <head>
        <meta charSet="utf-8" />
        <meta httpEquiv="x-ua-compatible" content="ie=edge" />
        <meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no" />
        {props.headComponents}
      </head>
      <body {...(props.bodyAttributes as any)}>
        {props.preBodyComponents}
        <div key="body" id="___gatsby" dangerouslySetInnerHTML={{ __html: props.body }} />
        {props.postBodyComponents}
      </body>
    </html>
  )
}

/**
 * Tells the server renderer (ssr.tsx) that `body` is written into the document as it is, exactly
 * once: it renders the document around a placeholder instead of the page's markup
 */
HTML.goatlyDefaultHtml = true

export default HTML
