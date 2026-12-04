import { graphql } from "gatsby"
import { useTranslation } from "gatsby-plugin-react-i18next"

// limited to English by the plugin's `pages` option: there is no /de/only-english/
export default function OnlyEnglish() {
  const { t } = useTranslation()
  return <h1 id="title">{t("Welcome")}</h1>
}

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
