import { graphql } from "gatsby"
import { useTranslation } from "gatsby-plugin-react-i18next"

export default function NotFound() {
  const { t } = useTranslation()
  return <h1 id="title">{t("NotFound")}</h1>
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
