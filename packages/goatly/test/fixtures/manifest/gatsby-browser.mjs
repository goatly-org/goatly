// Lets the browser test wait for hydration before it clicks a link: a click before that is a
// plain <a> click, a full page load (as in Gatsby).
export const onInitialClientRender = () => {
  window.__initialClientRender = true
}
