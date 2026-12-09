---
"goatly": patch
---

Plugins' `pluginOptionsSchema` gets Joi 17, the version Gatsby passes, instead of Joi 18: sites whose plugins use gatsby-plugin-utils (gatsby-plugin-image, gatsby-plugin-sharp and others) install one copy of Joi.
