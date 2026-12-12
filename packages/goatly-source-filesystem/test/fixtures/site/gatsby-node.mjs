import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
// (installed under the old name, see package.json)
import {
  createFileNodeFromBuffer,
  createFilePath,
  createRemoteFileNode,
} from "gatsby-source-filesystem"
import { createFileNode } from "gatsby-source-filesystem/create-file-node"
// (default imports, as of gatsby-source-filesystem's CommonJS modules)
import sourceFilesystem from "gatsby-source-filesystem"
import utils from "gatsby-source-filesystem/utils"

// test/build.e2e.test.ts sets
//   REMOTE_URL: a file to download with the package's createRemoteFileNode (and a buffer for its
//   createFileNodeFromBuffer)
//   ORIGINAL_SOURCE_FILESYSTEM: the directory of gatsby-source-filesystem 5.16, whose
//   createFileNodeFromBuffer creates a File node, as source plugins create them; and next to which
//   a plugin that depends on it requires it (required.json: whether it got this package's modules)
export const sourceNodes = async ({ actions: { createNode }, createNodeId, getCache }) => {
  if (process.env.REMOTE_URL) {
    await createRemoteFileNode({ url: process.env.REMOTE_URL, createNode, createNodeId, getCache })
    await createFileNodeFromBuffer({
      buffer: Buffer.from("Ours, from a buffer.\n"),
      name: "our-buffer",
      ext: ".txt",
      createNode,
      createNodeId,
      getCache,
    })
  }
  if (process.env.ORIGINAL_SOURCE_FILESYSTEM) {
    // (as gatsby-source-contentful and gatsby-plugin-image require them)
    const dependent = createRequire(
      path.join(process.env.ORIGINAL_SOURCE_FILESYSTEM, "../dependent.js"),
    )
    fs.writeFileSync(
      path.join(import.meta.dirname, "required.json"),
      JSON.stringify({
        ".": dependent("gatsby-source-filesystem").createRemoteFileNode === createRemoteFileNode,
        "./create-file-node":
          dependent("gatsby-source-filesystem/create-file-node").createFileNode === createFileNode,
        "./create-file-node.js":
          dependent("gatsby-source-filesystem/create-file-node.js").createFileNode ===
          createFileNode,
        // (the default exports, as their members)
        "./utils.js":
          dependent("gatsby-source-filesystem/utils.js").getRemoteFileName ===
          // oxlint-disable-next-line import/no-named-as-default-member
          utils.getRemoteFileName,
        // oxlint-disable-next-line import/no-named-as-default-member
        default: sourceFilesystem.createRemoteFileNode === createRemoteFileNode,
        // (an ES module with the original installed next to it, see test/build.e2e.test.ts)
        import: (await import("./lib/importer.mjs")).createRemoteFileNode === createRemoteFileNode,
        resolve: dependent.resolve("gatsby-source-filesystem"),
      }),
    )
    // (by its path, which isn't redirected: goatly warns)
    const original = createRequire(import.meta.url)(process.env.ORIGINAL_SOURCE_FILESYSTEM)
    await original.createFileNodeFromBuffer({
      buffer: Buffer.from("From a buffer.\n"),
      name: "from-buffer",
      ext: ".txt",
      createNode,
      createNodeId,
      getCache,
    })
  }
}

export const onCreateNode = ({ node, getNode, actions }) => {
  if (node.internal.type === "MarkdownRemark")
    actions.createNodeField({
      node,
      name: "slug",
      value: createFilePath({ node, getNode, basePath: "content" }),
    })
}

export const createPages = async ({ graphql, actions }) => {
  const { data } = await graphql(`
    {
      allMarkdownRemark {
        nodes {
          id
          fields {
            slug
          }
        }
      }
    }
  `)
  for (const post of data.allMarkdownRemark.nodes)
    actions.createPage({
      path: post.fields.slug,
      component: path.resolve("src/templates/post.js"),
      context: { id: post.id },
    })
}
