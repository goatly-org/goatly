// gatsby-source-filesystem's error codes (error-utils.js)
export const CODES = {
  Generic: `10000`,
  MissingResource: `10001`,
}

const pluginPrefix = `gatsby-source-filesystem`

export function prefixId(id: string): string {
  return `${pluginPrefix}_${id}`
}

export const ERROR_MAP = {
  [CODES.Generic]: {
    text: (context: { sourceMessage: string }) => context.sourceMessage,
    level: `ERROR`,
    type: `PLUGIN`,
  },
  [CODES.MissingResource]: {
    text: (context: { sourceMessage: string }) => context.sourceMessage,
    level: `ERROR`,
    type: `PLUGIN`,
    category: `USER`,
  },
}
