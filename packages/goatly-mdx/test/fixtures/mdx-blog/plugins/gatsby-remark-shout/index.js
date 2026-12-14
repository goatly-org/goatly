// A gatsby-remark-* plugin (gatsbyRemarkPlugins): replaces `shout:` inline code with its text in
// upper case (`` `shout:loud` `` becomes "LOUD!" with the suffix option "!"). It needs the file's
// Mdx node, as gatsby-remark-images does.
module.exports = ({ markdownAST, markdownNode }, { suffix = "" }) => {
  if (markdownNode?.internal.type !== "Mdx") throw new Error("gatsby-remark-shout: no Mdx node")
  const visit = (node) => {
    if (node.type === "inlineCode" && node.value.startsWith("shout:")) {
      node.type = "text"
      node.value = node.value.slice("shout:".length).toUpperCase() + suffix
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(markdownAST)
  return markdownAST
}
