/** what gatsby-plugin-mdx's page component paths add to the template's path (Gatsby 5) */
export const CONTENT_FILE_PATH_QUERY = "?__contentFilePath="

/**
 * Query parameters that may follow the content file's path in a module id: gatsby-plugin-mdx's own
 * `&export=default|head` (webpack's split of a template into its component and its Head), and the
 * ones the Vite dev server appends to module URLs (`&t=` timestamps of hot updates, `&import`,
 * `&direct`, `&v=`). None of them is part of the path.
 */
const TRAILING_PARAMS_RE = /&(?:export=(?:default|head)|t=\d+|import|direct|v=[\w-]+)$/

/**
 * Splits a page component path or a Vite module id of the form
 * `/abs/template.tsx?__contentFilePath=/abs/post.mdx` (the Gatsby 5 pattern for MDX pages) into
 * the template file and the content file. `undefined` for any other id, e.g. a plain `.mdx` page
 * of src/pages, which is compiled on its own.
 */
export function splitContentFilePath(
  id: string,
): { template: string; content: string } | undefined {
  const at = id.indexOf(CONTENT_FILE_PATH_QUERY)
  if (at < 0) return undefined
  let content = id.slice(at + CONTENT_FILE_PATH_QUERY.length)
  for (let m = TRAILING_PARAMS_RE.exec(content); m; m = TRAILING_PARAMS_RE.exec(content))
    content = content.slice(0, m.index)
  if (!content) return undefined
  return { template: id.slice(0, at), content }
}

/** the file of a module id: its path without the query */
export const fileOfId = (id: string) => id.split("?")[0]!
