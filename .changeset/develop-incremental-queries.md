---
"goatly": patch
---

Make data and file refreshes in `goatly develop` incremental: queries are extracted again only from changed files and validated again only when their fragments or the schema changed, and only the page data and static query results whose nodes changed are computed again (all of them after a schema change or `/__refresh`). `GOATLY_INCREMENTAL_QUERIES=false` computes all of them again on every refresh, as before.
