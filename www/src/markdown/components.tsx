import type { ComponentProps } from "react"
import { Link } from "goatly"

function Anchor({ href = "", children, ...props }: ComponentProps<"a">) {
  // links to other pages of the site load them without a reload
  if (href.startsWith("/")) {
    return (
      <Link to={href} {...props}>
        {children}
      </Link>
    )
  }
  return (
    <a href={href} {...props}>
      {children}
    </a>
  )
}

/** a heading with a link to it */
const heading = (Tag: "h2" | "h3" | "h4") =>
  function Heading({ id, children }: ComponentProps<"h2">) {
    return (
      <Tag id={id}>
        {children}
        <a href={`#${id}`} className="anchor" aria-label="Link to this section">
          #
        </a>
      </Tag>
    )
  }

/** scrolls sideways on narrow screens */
function Table(props: ComponentProps<"table">) {
  return (
    <div className="table-scroll">
      <table {...props} />
    </div>
  )
}

const STATUSES = new Set(["Supported", "Partly", "No effect", "Not supported", "Added"])

/** the statuses in the tables of docs/compatibility.md get their colours */
function Cell({ children, ...props }: ComponentProps<"td">) {
  const isStatus = typeof children === "string" && STATUSES.has(children)
  return (
    <td {...props}>
      {isStatus ? (
        <span className="status" data-status={children.toLowerCase().replace(" ", "-")}>
          {children}
        </span>
      ) : (
        children
      )}
    </td>
  )
}

/** a fenced code block, highlighted at build time (remark.ts) */
function CodeBlock({ html }: { html: string }) {
  return (
    // focusable, so that the keyboard can scroll it
    <pre className="code-block" tabIndex={0}>
      <code dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  )
}

/** a Mermaid diagram, drawn at build time (remark.ts) */
function Diagram({ svg }: { svg: string }) {
  return <div className="mermaid" dangerouslySetInnerHTML={{ __html: svg }} />
}

const components = {
  a: Anchor,
  h2: heading("h2"),
  h3: heading("h3"),
  h4: heading("h4"),
  table: Table,
  td: Cell,
  CodeBlock,
  Diagram,
}

/** what Markdown and MDX files are rendered with (the `provider` option of @goatly/mdx) */
export const useMDXComponents = () => components
