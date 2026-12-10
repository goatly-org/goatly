import type { ReactNode } from "react"

interface HtmlProps {
  htmlAttributes?: Record<string, unknown>
  headComponents?: ReactNode[]
  bodyAttributes?: Record<string, unknown>
  preBodyComponents?: ReactNode[]
  body: string
  postBodyComponents?: ReactNode[]
}

/** A custom html.js (Gatsby's default markup plus a marker) */
export default function HTML(props: HtmlProps) {
  return (
    <html {...(props.htmlAttributes as any)}>
      <head>
        <meta charSet="utf-8" />
        <meta httpEquiv="x-ua-compatible" content="ie=edge" />
        <meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no" />
        <noscript id="custom-html" />
        {/* html.js sees the page markup, and its own comments are kept */}
        <meta
          name="body-has-markup"
          content={String(props.body.includes('id="gatsby-focus-wrapper"'))}
        />
        <noscript
          id="html-comments"
          dangerouslySetInnerHTML={{ __html: "<!--googleoff: all-->kept<!--googleon: all-->" }}
        />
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
