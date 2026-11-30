import { LocalizedLink } from "gatsby-theme-i18n"
import { useTranslation } from "react-i18next"

export default function About() {
  const { t } = useTranslation()
  return (
    <main>
      <h1 id="title">{t("about")}</h1>
      <p id="text">{t("about:text")}</p>
      <p id="footer">{t("footer:note")}</p>
      <p id="imprint">{t("legal/imprint:title")}</p>
      <p id="news">{t("news:title", "no news")}</p>
      <LocalizedLink id="home" to="/">
        {t("welcome")}
      </LocalizedLink>
    </main>
  )
}
