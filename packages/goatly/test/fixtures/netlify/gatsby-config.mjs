// gatsby-plugin-netlify as sites use it: custom headers for all paths and for one page, a header
// for every page, and the default security and caching headers. NETLIFY_VARIANT=options turns the
// defaults off and transforms the headers instead (test/netlify.e2e.test.ts builds both).
const options =
  process.env.NETLIFY_VARIANT === "options"
    ? {
        headers: { "/about/": ["X-About: yes"] },
        mergeSecurityHeaders: false,
        mergeCachingHeaders: false,
        generateMatchPathRewrites: false,
        transformHeaders: (headers, path) => [...headers, `X-Path: ${path}`],
      }
    : {
        headers: {
          "/*": ["X-Frame-Options: SAMEORIGIN", "Permissions-Policy: interest-cohort=()"],
          "/about/": ["X-About: yes"],
        },
        allPageHeaders: ["X-Fixture: netlify"],
        mergeSecurityHeaders: true,
      }

export default {
  plugins: [{ resolve: "gatsby-plugin-netlify", options }],
}
