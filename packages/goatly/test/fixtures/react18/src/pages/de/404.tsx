import { useEffect } from "react"
import { Link, type HeadFC, type PageProps } from "gatsby"

/** the 404 page of /de/… (notFoundPages in gatsby-config) */
export default function NichtGefunden({ location, path }: PageProps) {
  // e2e: mounted once per URL (not again when hydration switches from the 404 page's own URL)
  useEffect(() => {
    const w = window as any
    w.__nfMounts = (w.__nfMounts ?? 0) + 1
  }, [])
  return (
    <main>
      <h1>Seite nicht gefunden</h1>
      <p id="nf-path">{location.pathname}</p>
      <p id="nf-prop-path">{path}</p>
      <Link id="to-de-missing" to="/de/auch-weg/">
        Auch weg
      </Link>
      <Link id="to-en-missing" to="/gone/">
        Gone
      </Link>
    </main>
  )
}

export const Head: HeadFC = () => (
  <>
    <title>Nicht gefunden</title>
    <html lang="de" />
  </>
)
