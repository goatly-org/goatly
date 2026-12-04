import { Link, useI18next } from "gatsby-plugin-react-i18next"

// a module that also calls `require()` (webpack accepted that): in develop, its import of the
// CommonJS plugin package still gets the named exports
const labels = require("./labels.json")

export function LanguageSwitcher() {
  const { languages, originalPath, language } = useI18next()
  return (
    <ul id="languages">
      {languages.map((lng) => (
        <li key={lng}>
          <Link id={`lang-${lng}`} to={originalPath} language={lng} aria-current={lng === language}>
            {labels[lng]}
          </Link>
        </li>
      ))}
    </ul>
  )
}
