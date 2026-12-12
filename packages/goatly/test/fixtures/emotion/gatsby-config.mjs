// gatsby-plugin-emotion as sites use it (theme-ui's docs, gatsby-starter-gcn, hasura's
// gitbook-starter): the css prop without a JSX pragma, styled components, component selectors,
// <Global> styles and a ThemeProvider. test/emotion.e2e.test.ts builds it.
export default {
  siteMetadata: { title: "Emotion fixture" },
  plugins: ["gatsby-plugin-emotion"],
}
