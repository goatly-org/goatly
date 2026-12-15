---
"goatly": patch
---

Prefetching no longer reads all of the document's links for each JS or CSS file it prefetches. Over a long session on a large site, this work grew with the square of the number of prefetched files (about 0.6 s at 2,000 files).
