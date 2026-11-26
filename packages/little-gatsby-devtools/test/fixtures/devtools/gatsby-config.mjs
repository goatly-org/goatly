// The site of test/panel.e2e.test.ts: DevTools and the Datastore panel in develop only, imported
// there, so builds and query workers never load them. DevTools' one-time-code auth is off unless
// LG_DEVTOOLS_AUTH=1 (the tests connect without a browser to confirm the code in).
export default {
  siteMetadata: { title: "DevTools fixture" },
  vite: async ({ stage }) =>
    stage === "develop"
      ? {
          plugins: [
            (await import("@vitejs/devtools")).DevTools({
              clientAuth: process.env.LG_DEVTOOLS_AUTH === "1",
              builtinDevTools: { integrations: false, terminals: false },
            }),
            (await import("little-gatsby-devtools")).datastoreInspector(),
          ],
        }
      : {},
}
