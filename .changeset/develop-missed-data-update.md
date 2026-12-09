---
"goatly": patch
---

Fix pages in `goatly develop` that kept showing old data when the site's data changed while they were still loading: the page now loads its data again once it starts listening for updates.
