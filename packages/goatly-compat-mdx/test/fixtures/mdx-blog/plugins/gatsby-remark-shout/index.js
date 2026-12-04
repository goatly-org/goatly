// A gatsby-remark-* plugin (gatsbyRemarkPlugins): replaces `shout:` inline code with its text in
// upper case (`` `shout:loud` `` becomes "LOUD!" with the suffix option "!").
module.exports = ({ markdownAST }, { suffix = "" }) => {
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
