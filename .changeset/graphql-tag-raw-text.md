---
"goatly": patch
---

Read the text of `graphql` tags raw, as Gatsby does: an escape in a query, as in `regex: "/a\\.b/"`, is GraphQL's, not JavaScript's. Before, such a query failed. A `graphql()` call still reads its argument's string value.
