import fs from "node:fs"
import path from "node:path"
import type { GatsbyNode } from "goatly"
import { githubUrl, REPO, sitePath } from "./src/markdown/paths"
import type { DocContext } from "./src/templates/doc"

const favicons = path.join(REPO, "assets", "brand", "favicon")
const staticDir = path.join(import.meta.dirname, "static")

// The favicons need fixed URLs (/favicon.ico, …), so they are copied from the brand assets into
// static/ instead of being imported. The png/ subfolder is left out (see its README).
export const onPreBootstrap: GatsbyNode["onPreBootstrap"] = () => {
  fs.mkdirSync(staticDir, { recursive: true })
  for (const entry of fs.readdirSync(favicons, { withFileTypes: true })) {
    if (entry.isFile() && entry.name !== "README.md") {
      fs.copyFileSync(path.join(favicons, entry.name), path.join(staticDir, entry.name))
    }
  }
  // the images of the docs (src/markdown/remark.ts)
  fs.cpSync(path.join(REPO, "docs", "images"), path.join(staticDir, "docs", "images"), {
    recursive: true,
  })
}

interface DocsGroup {
  title: string
  pages: Array<{ title: string; path: string; description: string; file: string }>
}

const readRepoFile = (file: string) => fs.readFileSync(path.join(REPO, file), "utf8")
const plain = (markdown: string) => markdown.replaceAll("`", "").trim()

/**
 * The groups and the order of the docs: the tables of docs/README.md, and the table of the packages in
 * the README of the repository. They are the navigation on GitHub, too.
 */
function readDocsGroups(): DocsGroup[] {
  const sections = [
    ...readRepoFile("docs/README.md").split(/^## /m).slice(1),
    ...readRepoFile("README.md")
      .split(/^## /m)
      .filter((section) => section.startsWith("Packages\n")),
  ]
  const groups = sections.map((section) => {
    const isPackages = section.startsWith("Packages\n")
    const pages = []
    for (const line of section.split("\n")) {
      const [, title, link, cells] = /^\| \[(.+?)\]\((\S+?)\)\s*\|(.*)\|\s*$/.exec(line) ?? []
      if (!title || !link) continue
      const file = isPackages ? `${link}/README.md` : path.posix.join("docs", link)
      const page = sitePath(file)
      // (the examples are not pages, nor is packages/goatly, whose README is the one of the repository)
      if (!page) continue
      pages.push({
        title: plain(title),
        path: page,
        description: plain(cells!.split("|").at(-1)!),
        file,
      })
    }
    return { title: section.slice(0, section.indexOf("\n")), pages }
  })
  return groups.filter((group) => group.pages.length > 0)
}

export const createSchemaCustomization: GatsbyNode["createSchemaCustomization"] = ({ actions }) => {
  actions.createTypes(`
    type DocsGroup implements Node @dontInfer {
      order: Int!
      title: String!
      pages: [DocsGroupPage!]!
    }
    type DocsGroupPage {
      title: String!
      path: String!
      description: String!
    }
  `)
}

export const sourceNodes: GatsbyNode["sourceNodes"] = ({
  actions,
  createNodeId,
  createContentDigest,
}) => {
  readDocsGroups().forEach((group, order) => {
    const data = { ...group, order }
    actions.createNode({
      ...data,
      id: createNodeId(`docs-group-${group.title}`),
      internal: { type: "DocsGroup", contentDigest: createContentDigest(data) },
    })
  })
}

export const createPages: GatsbyNode["createPages"] = async ({ actions, graphql, reporter }) => {
  const { data, errors } = await graphql<{
    allMdx: { nodes: Array<{ id: string; internal: { contentFilePath: string } }> }
  }>(`
    {
      allMdx {
        nodes {
          id
          internal {
            contentFilePath
          }
        }
      }
    }
  `)
  if (errors) throw errors[0]
  const ids = new Map(
    data!.allMdx.nodes.map((node) => [
      path.relative(REPO, node.internal.contentFilePath).replaceAll("\\", "/"),
      node.id,
    ]),
  )
  const listed = new Set(["docs/README.md"])
  for (const page of readDocsGroups().flatMap((group) => group.pages)) {
    listed.add(page.file)
    const context: DocContext = {
      id: ids.get(page.file)!,
      title: plain(/^# (.+)$/m.exec(readRepoFile(page.file))![1]!),
      description: page.description,
      source: githubUrl(page.file),
    }
    actions.createPage({
      path: page.path,
      component: `${templateOf(page.path)}?__contentFilePath=${path.join(REPO, page.file)}`,
      context,
    })
  }
  const missing = [...ids.keys()].filter((file) => !file.startsWith("www/") && !listed.has(file))
  if (missing.length > 0) {
    reporter.panicOnBuild(
      `The docs don't list ${missing.join(", ")}: add it to a table in docs/README.md, or, for a package, in README.md.`,
    )
  }
}

/** docs/compatibility.md has a template of its own, with a search */
function templateOf(page: string) {
  const template = page === "/compatibility/" ? "compatibility" : "doc"
  return path.join(import.meta.dirname, "src", "templates", `${template}.tsx`)
}
