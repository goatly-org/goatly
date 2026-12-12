// The onCreateWebpackConfig idiom of many Gatsby sites (e.g. bchiang7/v4, gatsby-starter-ghost):
// modules that touch `window` when they are imported are replaced by an empty module during SSR.
export const onCreateWebpackConfig = ({ stage, loaders, actions }) => {
  if (stage === "build-html" || stage === "develop-html") {
    actions.setWebpackConfig({
      module: {
        rules: [
          // a package from node_modules, by the path it resolves to
          { test: /browser-only-lib/, use: loaders.null() },
          // a module of the site itself, with an array of loaders
          { test: /src[\\/]browser-only-local\.js$/, use: [loaders.null()] },
        ],
      },
    })
  }
}
