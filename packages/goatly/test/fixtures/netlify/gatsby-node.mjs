// redirects of each kind gatsby-plugin-netlify writes to _redirects, and a client-only route (its
// matchPath becomes a rewrite)
export const createPages = ({ actions }) => {
  const { createRedirect } = actions
  createRedirect({ fromPath: "/old/", toPath: "/about/", isPermanent: true })
  createRedirect({ fromPath: "/temp/", toPath: "/" })
  createRedirect({ fromPath: "/api/*", toPath: "https://api.example.com/:splat", statusCode: 200 })
  createRedirect({ fromPath: "/forced/", toPath: "/about/", isPermanent: true, force: true })
  createRedirect({
    fromPath: "/de/*",
    toPath: "/de/404.html",
    statusCode: 404,
    conditions: { language: ["de"] },
  })
}

export const onCreatePage = ({ page, actions }) => {
  if (page.path === "/app/") {
    actions.deletePage(page)
    actions.createPage({ ...page, matchPath: "/app/*" })
  }
}
