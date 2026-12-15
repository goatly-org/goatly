---
"goatly": patch
---

Schema inference now types a field whose values are all `""` as `String`, like Gatsby. Before, such a field got no type, and a query for it failed (for example `fields.author` set to `""` by `createNodeField`, or `site { pathPrefix }` without a path prefix). As in Gatsby, `""` together with dates gives `Date`, and `""` together with numbers, booleans or objects is a conflict: the field is left out with a warning.
