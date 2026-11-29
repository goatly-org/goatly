import type { GatsbyNode } from "little-gatsby"
import { findStaticImageBabelPlugin, staticImagePlugin } from "./static-image"

/**
 * Adds the StaticImage transform (see static-image.ts) to little-gatsby's Vite config, for the
 * stages gatsby-plugin-image registered its Babel plugin for.
 */
export const onCreateViteConfig: NonNullable<GatsbyNode["onCreateViteConfig"]> = ({
  store,
  stage,
  isSourceFile,
  preprocessSource,
}) => {
  const babel = findStaticImageBabelPlugin(store.getState(), stage)
  if (!babel) return
  return { plugins: [staticImagePlugin({ ...babel, isSourceFile, preprocessSource })] }
}
