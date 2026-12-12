// gatsby-source-filesystem's error codes (error-utils.js), which it registers but never uses
const CODES = {
  Generic: `10000`,
  MissingResource: `10001`,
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
