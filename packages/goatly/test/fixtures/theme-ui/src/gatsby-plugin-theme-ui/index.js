// replaces gatsby-plugin-theme-ui's own src/index.js (an empty theme), like Gatsby's shadowing
const theme = {
  config: { initialColorModeName: "light", useColorSchemeMediaQuery: false },
  colors: {
    text: "#101010",
    background: "#fffff0",
    primary: "#663399",
    modes: {
      dark: { text: "#f0f0f0", background: "#101020", primary: "#ff99cc" },
    },
  },
  fonts: { body: "Georgia, serif" },
  space: [0, 4, 8, 16, 32],
  styles: {
    root: { fontFamily: "body", color: "text", bg: "background" },
  },
}

export default theme
