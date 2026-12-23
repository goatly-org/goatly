---
"@goatly/redact": minor
---

Update TanStack Redact to 0.5.0, which sites now have to install (`npm install @tanstack/redact@0.5.0`). Components whose parent re-renders with the same JSX are skipped, as in React, also below a class component that skips its render. Nested Suspense boundaries show their content and fallbacks correctly while one of them waits, and `startTransition` updates below a waiting boundary are no longer lost.
