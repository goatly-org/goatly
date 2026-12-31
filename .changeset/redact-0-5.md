---
"@goatly/redact": minor
---

Update TanStack Redact to 0.5.11, which sites now have to install (`npm install @tanstack/redact@0.5.11`). Components whose parent re-renders with the same JSX are skipped, as in React, also below a class component that skips its render. Nested Suspense boundaries show their content and fallbacks correctly while one of them waits, and `startTransition` updates below a waiting boundary are no longer lost. A Suspense boundary that renders in the browser after a hydration mismatch shows its fallback when its content suspends. The DOM of content that suspends again is hidden completely, portals and bare text included, and `useDeferredValue` with a new object on every render no longer renders forever. A `useId` below an unnamed `<ViewTransition>` gets the same id as with React. Class components whose parent re-renders with the same JSX are skipped too, and content that a `replaceRenderer` plugin left suspended is rendered in the browser by Redact itself.
