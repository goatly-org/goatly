---
"goatly": patch
---

Speed up cold builds of large sites: the main thread creates the output directories of the pages it is about to hand out to the query workers, which no longer contend for the lock of the directory their pages share.
