---
"goatly": patch
---

When `createPage` creates a page again with another template (no `deletePage` before), the page now leaves its old template. A template without pages is no longer bundled, and its query is no longer extracted.
