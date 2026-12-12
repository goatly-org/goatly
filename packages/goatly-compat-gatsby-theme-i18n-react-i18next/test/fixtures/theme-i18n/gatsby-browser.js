// Lets the develop test wait for hydration before it edits a translation: the client listens for
// data and module updates from then on, and an update announced earlier is not seen.
export const onInitialClientRender = () => {
  window.__initialClientRender = true
}
