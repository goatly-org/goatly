---
"goatly": patch
---

Serve pages whose path has an extension (`/docs/intro.html`, `/docs/v1.2`) in develop to clients that don't ask for HTML, such as curl, `fetch` and link checkers, as Gatsby does. They got a 404; browsers got the page.
