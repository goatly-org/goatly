---
"goatly": patch
---

Run slow page queries in query workers also when there are fewer than 500 of them: they start in the main thread, and those left move to workers when the main thread would work on them for 10 seconds or more. A site with 384 queries that highlight code with type checking builds in about 110 s instead of about 200 s on Node, with about 800 MB more memory for 3 workers. `parallelQueryRunning: false` keeps all queries in the main thread, as before.
