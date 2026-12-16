---
"goatly": patch
---

Define Node's `global` as `globalThis` in the browser bundle, as webpack did, so older npm packages that read `global` work in develop and in the build.
