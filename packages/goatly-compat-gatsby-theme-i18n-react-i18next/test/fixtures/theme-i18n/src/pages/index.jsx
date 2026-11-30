import { LocalizedLink, LocalesList, useLocalization } from "gatsby-theme-i18n"
import { useTranslation } from "react-i18next"

export default function Index() {
  const { t } = useTranslation()
  const { locale } = useLocalization()
  return (
    <main>
      <h1 id="title">{t("welcome")}</h1>
      <p id="greeting">{t("greeting", { name: "Goatly" })}</p>
      <p id="locale">{locale}</p>
      <LocalizedLink id="about" to="/about/">
        {t("about")}
      </LocalizedLink>
      <LocalesList />
    </main>
  )
}
