export default {
  siteMetadata: { title: "React 18 fixture", siteUrl: "https://example.com" },
  trailingSlash: "always",
  // goatly: unknown URLs under /de/ get src/pages/de/404.tsx
  notFoundPages: ["/de"],
  // goatly: client-side navigations run in a view transition (the browser tests navigate with it)
  viewTransitions: true,
}
