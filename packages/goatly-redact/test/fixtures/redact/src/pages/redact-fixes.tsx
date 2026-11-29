import { Link, type HeadFC } from "gatsby"

/** Gaps of Redact 0.3 that goatly patches (see packages/goatly-redact/src/redact-patches.ts) */
export default function RedactFixes() {
  return (
    <main>
      <h1>Redact fixes</h1>
      {/* javascript: URLs are blocked, like React */}
      {/* oxlint-disable-next-line react/jsx-no-script-url -- what the test is about */}
      <a id="js-url" href="javascript:window.__jsUrlRan=true">
        js url
      </a>
      {/* SVG attribute names */}
      <svg
        id="svg"
        width="100"
        height="40"
        viewBox="0 0 100 40"
        xmlnsXlink="http://www.w3.org/1999/xlink"
      >
        <defs>
          <linearGradient id="grad">
            <stop id="stop" offset="0" stopColor="rgb(255, 0, 0)" stopOpacity="0.5" />
          </linearGradient>
          <clipPath id="clip" clipPathUnits="objectBoundingBox">
            <rect width="1" height="1" />
          </clipPath>
          <circle id="dot" r="4" />
        </defs>
        <text id="svg-text" x="50" y="20" fontSize="12" textAnchor="middle">
          svg
        </text>
        <use id="use" xlinkHref="#dot" x="10" y="10" />
      </svg>
      {/* CSS custom properties keep their numbers */}
      <p
        id="css-var"
        style={{ ["--goatly-n" as string]: 2, ["--goatly-empty" as string]: "", opacity: 1 }}
      >
        css var
      </p>
      {/* <!-- in an inline script stays as written; the script does not run when created in the browser */}
      <script
        id="comment-script"
        dangerouslySetInnerHTML={{
          __html:
            'window.__comment="<!-- c -->";window.__literal="<\\!--";window.__fixRuns=(window.__fixRuns||0)+1',
        }}
      />
      <Link id="to-home" to="/">
        Home
      </Link>
    </main>
  )
}

export const Head: HeadFC = () => <title>Redact fixes</title>
