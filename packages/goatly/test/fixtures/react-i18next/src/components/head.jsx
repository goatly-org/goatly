// What sites put into Head for an i18n page: the html lang attribute and alternate links. Head is
// not wrapped by wrapPageElement (as in Gatsby), so it reads the page context the plugin sets.
export function I18nHead({ pageContext, title }) {
  const { language, languages, defaultLanguage, originalPath } = pageContext.i18n
  const url = (lng) =>
    `https://example.com${lng === defaultLanguage ? "" : `/${lng}`}${originalPath}`
  return (
    <>
      <html lang={language} />
      <title>{title}</title>
      {languages.map((lng) => (
        <link key={lng} rel="alternate" hrefLang={lng} href={url(lng)} />
      ))}
      <link rel="alternate" hrefLang="x-default" href={url(defaultLanguage)} />
    </>
  )
}
