---
"goatly": patch
---

Keep the trailing slash of page paths with a dot, as Gatsby does: `/blog/release-10.0/` was created as `/blog/release-10.0`, also in the sitemap. Only paths that end with `.html`, `.json`, `.js`, `.map`, `.txt`, `.xml`, or `.pdf` stay without it.
