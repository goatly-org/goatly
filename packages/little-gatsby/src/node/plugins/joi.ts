import JoiBase from "joi"

/**
 * Joi instance passed to `pluginOptionsSchema({ Joi })`.
 * Mirrors `gatsby-plugin-utils`' Joi, including the `subPlugins()` extension.
 */
export const Joi: any = (JoiBase as any).extend((joi: any) => ({
  type: "subPlugins",
  base: joi
    .array()
    .items(
      joi.alternatives(
        joi.string(),
        joi
          .object({
            resolve: joi.string(),
            options: joi.object({}).unknown(true),
          })
          .unknown(true),
      ),
    )
    .custom((value: any[]) =>
      value.map((v) =>
        typeof v === "string" ? { resolve: v, options: {} } : { options: {}, ...v },
      ),
    ),
  messages: {},
  rules: {
    entry: {
      method() {
        return this
      },
    },
  },
}))
