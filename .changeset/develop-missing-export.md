---
"goatly": patch
---

Report an import of a name that the module does not export in develop as the build does: `"X" is not exported by "module"`, with the importer, in the terminal and the error overlay. Before, server rendering failed with a misleading error (or got `undefined`), and in the browser the modules failed to link and the page stayed blank without an overlay.
