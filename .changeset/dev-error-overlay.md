---
"goatly": minor
---

`goatly develop` shows more errors in the browser's error overlay, with their place in the source and a code frame: uncaught errors in the browser (a component that throws no longer leaves only a blank page), pages that failed to render on the server, and errors in the site's queries, until they are fixed. The stack traces of server-rendering errors in the terminal point to the right line again on Node.
