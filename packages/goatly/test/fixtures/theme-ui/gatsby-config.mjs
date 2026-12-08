// gatsby-plugin-theme-ui as sites use it (theme-ui's docs, LekoArts' cara theme, storybook's
// frontpage): the theme in src/gatsby-plugin-theme-ui/index.js, the sx prop with the
// theme-ui as the `@jsxImportSource` and the older `@jsx jsx` pragma, theme-ui components and color
// modes. test/theme-ui.e2e.test.ts builds it.
export default {
  siteMetadata: { title: "Theme UI fixture" },
  plugins: ["gatsby-plugin-theme-ui"],
}
