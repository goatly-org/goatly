// The site of test/panel.e2e.test.ts: DevTools and the Datastore panel in develop only, imported
// there, so builds and query workers never load them. DevTools' one-time-code auth is off unless
// GOATLY_DEVTOOLS_AUTH=1 (the tests connect without a browser to confirm the code in).
export default {
  siteMetadata: { title: "DevTools fixture" },
  vite: async ({ stage }) =>
    stage === "develop"
      ? {
          plugins: [
            (await import("@vitejs/devtools")).DevTools({
              clientAuth: process.env.GOATLY_DEVTOOLS_AUTH === "1",
              // (no Messages dock: in @vitejs/devtools 0.8.3 its setup defines a getter on its dock
              // entry after awaiting, and when that takes over the hub's 10 ms dock refresh, the
              // entry is already frozen in the docks shared state: develop exits with DTK0014)
              builtinDevTools: { integrations: false, terminals: false, messages: false },
            }),
            (await import("@goatly/devtools")).datastoreInspector(),
          ],
        }
      : {},
}
