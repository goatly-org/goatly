# @goatly/compat-gatsby-theme-i18n-react-i18next

[gatsby-theme-i18n-react-i18next](https://www.npmjs.com/package/gatsby-theme-i18n-react-i18next)
for [goatly](../goatly): the same Gatsby plugin with the same options, for sites that use
gatsby-theme-i18n with react-i18next (such as nodejs.dev did).

The original plugin's `wrapPageElement` loads the translation files with a webpack "require
context":

```js
require(`${GATSBY_THEME_I18N_REACT_I18NEXT}/${locale}/${name}.json`)
```

webpack bundles every JSON file below the `locales` directory and picks one at runtime. Vite and
Rolldown leave that `require` in the browser bundle, where it throws, so no page hydrates. goatly
stops the build when the original plugin is in gatsby-config and points here.

## Installation

```bash
npm install @goatly/compat-gatsby-theme-i18n-react-i18next
npm uninstall gatsby-theme-i18n-react-i18next
```

Requirements: goatly, `react`, `i18next` and `react-i18next` (as for the original plugin; tested
with i18next 22 and react-i18next 12).

## Usage

Put it in place of `gatsby-theme-i18n-react-i18next` in gatsby-config, with the same options:

```js
// gatsby-config.mjs
export default {
  plugins: [
    { resolve: "gatsby-theme-i18n", options: { defaultLang: "en", configPath: "..." } },
    {
      resolve: "@goatly/compat-gatsby-theme-i18n-react-i18next",
      options: {
        locales: "./i18n/react-i18next", // <locales>/<locale>/<namespace>.json
        i18nextOptions: { ns: ["translation", "blog"] },
      },
    },
  ],
}
```

gatsby-theme-i18n itself works unchanged, but it requires `mkdirp` without declaring it (with Gatsby,
npm hoisted it from Gatsby's own dependencies): install `mkdirp` in the site as well.

## How it works

- `onCreateViteConfig` adds a Vite plugin with a virtual module that imports every
  `<locales>/<locale>/<namespace>.json` file, keyed `<locale>/<namespace>`. Like webpack's require
  context, all of them are in the browser bundle.
- `wrapPageElement` (browser and server rendering) initialises i18next's default instance in the
  page's `locale` (the page context gatsby-theme-i18n sets) with the namespaces of
  `i18nextOptions.ns`, and wraps the page in react-i18next's `I18nextProvider`, as the original does.
  The defaults are the original's: namespace `translation`, `fallbackLng: "en"`, synchronous
  initialisation and no HTML escaping.
- In `gatsby develop`, a changed file updates the page; an added or removed file reloads it.

One difference: when a namespace has no file for a locale, the original throws "Cannot find
module"; here i18next uses the file of the `fallbackLng` language (whose files are passed as well).
Namespaces in subdirectories (`legal/imprint` is `<locale>/legal/imprint.json`) and symbolic links
work as with the require context.

The Vite plugin is exported as well, for sites that load the files without the Gatsby plugin:

```js
import {
  themeI18nReactI18nextResources,
  RESOURCES_ID,
} from "@goatly/compat-gatsby-theme-i18n-react-i18next"
```
