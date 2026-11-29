// gatsby-plugin-manifest as sites use it: icons generated from one image, plus a German section
// with its own manifest (`localize`). MANIFEST_VARIANT=options changes every option that changes
// the output instead (test/manifest.e2e.test.ts builds both).
const common = {
  name: "Manifest fixture",
  short_name: "Fixture",
  start_url: "/",
  background_color: "#ffffff",
  theme_color: "#663399",
  display: "standalone",
  // (the test changes the icon in a copy)
  icon: process.env.MANIFEST_ICON ?? "src/images/icon.png",
}

const options =
  process.env.MANIFEST_VARIANT === "options"
    ? {
        ...common,
        cache_busting_mode: "name",
        legacy: false,
        include_favicon: false,
        theme_color_in_head: false,
        crossOrigin: "use-credentials",
        icon_options: { purpose: "any maskable" },
      }
    : {
        ...common,
        lang: "en",
        localize: [{ start_url: "/de/", lang: "de", name: "Manifest-Fixture", short_name: "DE" }],
      }

export default {
  pathPrefix: "/blog",
  plugins: [{ resolve: "gatsby-plugin-manifest", options }],
}
