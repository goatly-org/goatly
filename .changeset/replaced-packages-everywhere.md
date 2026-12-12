---
"goatly": patch
---

A package that a plugin replaces (`goatly.replaces`) is now replaced for `require.resolve` too, and on Bun for `import`. goatly warns when a module loads a replaced package's own code anyway (by its path, say), which then runs next to its replacement.
