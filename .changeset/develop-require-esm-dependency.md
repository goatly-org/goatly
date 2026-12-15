---
"goatly": patch
---

Fix `require()` of a dependency's ES module in plugin packages' CommonJS files in develop: in the browser it now gives what webpack gives, so Babel's `_interopRequireDefault(require("outdent")).default` is the default export (gatsby-plugin-react-i18next threw "\_outdent.default is not a function" on pages without translations).
