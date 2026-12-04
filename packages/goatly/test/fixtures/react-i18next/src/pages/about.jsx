import { graphql } from "gatsby"
import { Link, useTranslation } from "gatsby-plugin-react-i18next"
import { I18nHead } from "../components/head"
import { LanguageSwitcher } from "../components/switcher"

// the plugin makes "about" the default namespace of this page, with "translation" as the fallback
export default function About() {
  const { t } = useTranslation()
  return (
    <main>
      <h1 id="title">{t("About")}</h1>
      <p id="text">{t("Text")}</p>
      <Link id="home" to="/">
        {t("Welcome")}
      </Link>
      <LanguageSwitcher />
    </main>
  )
}

export const Head = ({ pageContext }) => <I18nHead pageContext={pageContext} title="About" />

export const query = graphql`
  query ($language: String!) {
    locales: allLocale(
      filter: { ns: { in: ["translation", "about"] }, language: { eq: $language } }
    ) {
      edges {
        node {
          ns
          data
          language
        }
      }
    }
  }
`
