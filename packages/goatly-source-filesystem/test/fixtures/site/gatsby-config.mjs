export default {
  plugins: [
    {
      resolve: "@goatly/source-filesystem",
      // (a path relative to the site, and drafts not sourced)
      options: { name: "content", path: "./content", ignore: ["**/*.draft.md"] },
    },
    {
      resolve: "@goatly/source-filesystem",
      options: { name: "assets", path: `${import.meta.dirname}/assets`, fastHash: true },
    },
    "gatsby-transformer-remark",
  ],
}
