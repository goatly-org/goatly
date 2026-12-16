---
"goatly": patch
---

Give the location an absolute `href` while a page renders on the server, so that `new URL(location.href)` no longer stops the build. The server does not know the site's origin, so the `href` has the placeholder origin `http://localhost`, and `origin` and the host fields stay empty.
