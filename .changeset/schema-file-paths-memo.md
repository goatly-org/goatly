---
"goatly": patch
---

Free the set of File node paths that schema inference uses to find File links once the schema is built, in the main process and in each query worker (about 37 MB at 100k File nodes).
