---
"goatly": patch
---

Render the new page when a plugin navigates before the app has finished hydrating, such as gatsby-plugin-catch-links handling a click right after the page loads. Until now the URL changed but the page did not.
