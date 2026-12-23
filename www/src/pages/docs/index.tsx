import { Link, type HeadFC } from "goatly"
import { useDocsGroups } from "../../components/docs-nav"
import { GITHUB, link, shell } from "../../components/layout"
import { PageHead } from "../../components/page-head"
import { Seo } from "../../components/seo"

export default function DocsPage() {
  return (
    <main className={`${shell} pt-12 pb-24 md:pt-16`}>
      <PageHead title="Documentation">
        <p>
          New here? Start with{" "}
          <Link to="/docs/installation/" className={link}>
            Installation
          </Link>
          . The code of{" "}
          <a href={`${GITHUB}/tree/develop/examples`} className={link}>
            example sites
          </a>{" "}
          is on GitHub.
        </p>
      </PageHead>
      <div className="docs-index">
        {useDocsGroups().map((group) => (
          <section key={group.title}>
            <h2>{group.title}</h2>
            <ul>
              {group.pages.map((page) => (
                <li key={page.path}>
                  <Link to={page.path}>
                    <strong>{page.title}</strong>
                    <span>{page.description}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </main>
  )
}

export const Head: HeadFC = ({ location }) => (
  <Seo
    title="Documentation | goatly"
    description="Installation, configuration, features, and the architecture of goatly."
    pathname={location.pathname}
  />
)
