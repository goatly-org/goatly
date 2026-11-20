import { Link, type HeadFC, type PageProps } from "gatsby"

/** the 404 page of /de/… (notFoundPages in gatsby-config) */
export default function NichtGefunden({ location, path }: PageProps) {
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
