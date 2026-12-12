---
"goatly": patch
---

Speed up cold builds of large sites: the main thread creates the output directories of the pages it is about to hand out to the query workers, which no longer contend for the parent directory's lock, and createPages' queries may keep slim nodes in a tenth of the main thread's heap (as query workers do) instead of 128 MB, so a large type is no longer decoded twice.
