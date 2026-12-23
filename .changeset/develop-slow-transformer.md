---
"goatly": patch
---

Wait in develop until `onCreateNode` has transformed a changed file before running `createPages` and the page queries. When a transformer took longer than 50 ms, they ran without the file's child nodes (`Mdx`, `MarkdownRemark`), which failed with errors such as `Variable "$id" got invalid value undefined` until the next refresh.
