import { createUnplugin } from "unplugin"
import { transformHtmlBodyJsx } from "../vite/transforms"

export interface HtmlBodyJsxOptions {
  /** the files whose ids pass: `.js`, `.jsx`, `.ts`, `.tsx` (and their m/c forms) by default */
  id?: RegExp
  /** the files to rewrite (e.g. the site's own sources) */
  include?: (file: string) => boolean
  /** the module that exports `HtmlAttributes` and `BodyAttributes` */
  headTagsModule: string
}

/**
 * `<html>` and `<body>` JSX of a module (in a `Head` export) become components that set the
 * document's attributes (see `transformHtmlBodyJsx`).
 */
export const htmlBodyJsx = createUnplugin<HtmlBodyJsxOptions, false>((options) => ({
  name: "goatly:html-body-jsx",
  enforce: "pre",
  transform: {
    filter: {
      id: { include: options.id ?? /\.(m|c)?[jt]sx?(\?.*)?$/, exclude: /^\0/ },
      code: /<(?:html|body)/,
    },
    handler(code, id) {
      const file = id.split("?")[0]!
      if (options.include && !options.include(file)) return null
      return transformHtmlBodyJsx(code, id, options.headTagsModule)
    },
  },
}))
