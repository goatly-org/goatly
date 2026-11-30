import { graphql } from "gatsby"
import { Link, Trans, useTranslation } from "gatsby-plugin-react-i18next"
import { I18nHead } from "../components/head"
import { LanguageSwitcher } from "../components/switcher"

export default function Index() {
  const { t, i18n } = useTranslation()
  return (
    <main>
      <h1 id="title">{t("Welcome")}</h1>
      <p id="greeting">
        <Trans i18nKey="Greeting" values={{ name: "Goatly" }} />
      </p>
      <p id="language">{i18n.language}</p>
      <Link id="about" to="/about/">
        {t("About")}
      </Link>
      <LanguageSwitcher />
    </main>
  )
}

export const Head = ({ pageContext }) => <I18nHead pageContext={pageContext} title="Index" />

export const query = graphql`
  query ($language: String!) {
    locales: allLocale(filter: { language: { eq: $language } }) {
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
