---
"goatly": patch
---

Handle links to a fragment of the page (`<a href="#section">`) like Gatsby: they now run `onRouteUpdate` and `shouldUpdateScroll`, and back and forward restore the position of each entry. Before, on the first page of a visit nothing ran and back stayed at the fragment. A navigation within the same page (also `navigate("#section")`) no longer moves the focus to the page container either, so skip links keep the focus where the browser puts it.
