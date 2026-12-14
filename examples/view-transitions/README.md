# View transitions example

A goatly site with [view transitions](../../README.md#view-transitions) (`viewTransitions: true` in
`gatsby-config.ts`): the browser animates every client-side navigation.

| Where                                        | What it shows                                                                                                                       |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `src/components/goat-avatar.tsx`             | The same `view-transition-name` in the list and on a goat's page: the picture (and the name) morph from one into the other          |
| `src/components/layout.tsx`, `global.css`    | A header with its own `view-transition-name`, which stays put while the page changes                                                |
| `src/components/layout.tsx` (the About link) | `viewTransition={false}` on a `<Link>`: that navigation is not animated                                                             |
| `src/templates/goat.tsx` (the previous goat) | `viewTransition={{ types: ["back"] }}` on a `<Link>`: it animates like going back                                                   |
| `gatsby-browser.tsx`                         | The `onViewTransition` Browser API: it adds the `goat-to-goat` type to navigations from one goat to another                         |
| `src/styles/global.css`                      | `:active-view-transition-type()` with `forward`, `back` and `goat-to-goat`; slides only for `prefers-reduced-motion: no-preference` |

```bash
pnpm install
pnpm build     # or: pnpm develop
pnpm serve
```

Open a goat, go to the next and the previous one, and use the browser's back and forward buttons.
Browsers without the View Transition API, or with reduced motion turned on, show a cross-fade or
swap the page.
