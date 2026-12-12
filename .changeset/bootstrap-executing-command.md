---
"goatly": patch
---

Set `gatsby_executing_command` when goatly is started through its API too, as its CLI does: plugins read it, such as gatsby-source-filesystem, which watches its files in `develop`.
