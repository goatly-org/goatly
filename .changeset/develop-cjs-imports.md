---
"goatly": patch
---

In development, the site's own modules can import and re-export named exports from CommonJS packages, such as plugin packages whose main file is `module.exports = require("./dist")`. When a CommonJS file of the site changes while develop runs, the modules that import it are transformed again. Imports of dependencies that development SSR externalizes are left to the module runner's interop, so `exports.default` is not unwrapped twice.
