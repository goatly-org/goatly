import { useEffect, useId, useSyncExternalStore, version } from "react"
import { version as domVersion } from "react-dom"
import { graphql, Link, StaticQuery, useStaticQuery, type HeadFC } from "gatsby"
import Header from "../components/header"
import { Seo } from "../components/seo"

const subscribe = () => () => {}

export default function Index() {
  useEffect(() => {
    ;((window as any).__order ??= []).push("home effect")
  }, [])
  const id = useId()
  // "" while server rendering and hydrating, the browser's versions afterwards (Redact reports the
  // React version it implements)
  const clientVersion = useSyncExternalStore(
    subscribe,
    () => `${version}/${domVersion}`,
    () => "",
  )
  const data = useStaticQuery(graphql`
    query IndexSiteUrl {
      site {
        siteMetadata {
          siteUrl
        }
      }
    }
  `)
  return (
    <main>
      <h1>Home</h1>
      <Header greeting="Hi from the header" />
      <label htmlFor={id}>Name</label>
      <input id={id} />
      <p id="react-version-ssr">{version}</p>
      <p id="react-version-client">{clientVersion}</p>
      <p id="site-url">{data.site.siteMetadata.siteUrl}</p>
      <StaticQuery
        query={graphql`
          query IndexTitle {
            site {
              siteMetadata {
                title
              }
            }
          }
        `}
        render={(d) => <p id="static-query">{d.site.siteMetadata.title}</p>}
      />
      <nav>
        <Link id="to-about" to="/about/">
          About
        </Link>{" "}
        <Link id="to-sq" to="/head-only-sq/">
          Head static query
        </Link>{" "}
        <Link id="to-app" to="/app/profile/7/">
          App
        </Link>{" "}
        <Link id="to-scripts" to="/scripts/">
          Scripts
        </Link>{" "}
        <Link id="to-fixes" to="/redact-fixes/">
          Redact fixes
        </Link>
      </nav>
    </main>
  )
}

export const Head: HeadFC = () => (
  <>
    <Seo title="Home" description="Home page" />
    <link rel="canonical" href="https://example.com/" />
  </>
)
