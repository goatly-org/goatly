import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createProcessor } from "@mdx-js/mdx"
import { VFile } from "vfile"
import { splitFrontmatter } from "./frontmatter"
import {
  metadataOf,
  rehypeCollectText,
  remarkCollectHeadings,
  remarkCollectTocHeadings,
  type MdxMetadata,
} from "./metadata"
import { MARKDOWN_EXTENSIONS, markdownFormat, optionsFingerprint, type MdxOptions } from "./options"
import {
  gatsbyRemarkParserPlugins,
  gatsbyRemarkPlugins,
  remarkMdxHtml,
  remarkPathPrefix,
  remarkUnwrapImages,
  type FileData,
  type GatsbyRemarkHelpers,
} from "./remark"

/** the Node API helpers that a compile uses */
export interface CompilerHelpers extends GatsbyRemarkHelpers {
  cache: {
    get(key: string): Promise<any>
    set(key: string, value: unknown): Promise<unknown>
  }
  store: { getState(): any }
}

export interface Compiled {
  /** the JavaScript module (without JSX): its default export is the content's component */
  code: string
  meta: MdxMetadata
}

/** the plugin cache's key of the Mdx node of a file, which `onCreateNode` writes */
export const fileToMdxKey = (file: string) => `goatly-mdx-file>>>${file.replaceAll("\\", "/")}`

/** compiled files kept in memory per process (the plugin cache keeps all of them) */
const MEMORY_ENTRIES = 1000

type Format = "md" | "mdx"

/**
 * Compiles MDX files with the site's options. A file is compiled once per contents (and options):
 * the result – the module and the metadata of the Mdx fields – is kept in the plugin cache, which
 * goatly's processes share (the bundler, the query workers and the main process), and in memory.
 */
export class MdxCompiler {
  readonly fingerprint: string
  private readonly processors = new Map<Format, ReturnType<typeof createProcessor>>()
  private readonly memory = new Map<string, Promise<Compiled>>()

  constructor(
    readonly options: MdxOptions,
    private readonly helpers: CompilerHelpers,
    private readonly development = false,
  ) {
    const config = helpers.store.getState().config ?? {}
    this.fingerprint = optionsFingerprint(options, {
      pathPrefix: helpers.pathPrefix,
      jsxImportSource: config.jsxImportSource ?? null,
      development,
    })
  }

  isMdxFile(file: string) {
    return this.options.extensions.includes(path.extname(file))
  }

  formatOf(file: string): Format {
    if (
      typeof this.options.mdxOptions.format === "string" &&
      this.options.mdxOptions.format !== "detect"
    )
      return this.options.mdxOptions.format === "md" ? "md" : "mdx"
    return MARKDOWN_EXTENSIONS.has(path.extname(file).toLowerCase())
      ? markdownFormat(this.options, file)
      : "mdx"
  }

  /** the frozen processor of a format, built once: it can compile files concurrently */
  private processor(format: Format) {
    let processor = this.processors.get(format)
    if (processor) return processor
    const { mdxOptions, gatsbyRemarkPlugins: remarkPlugins } = this.options
    const config = this.helpers.store.getState().config ?? {}
    const {
      jsx: _jsx,
      format: _format,
      useDynamicImport: _dynamic,
      mdExtensions: _md,
      mdxExtensions: _mdx,
      ...rest
    } = mdxOptions
    processor = createProcessor({
      ...rest,
      format,
      // JavaScript without JSX, with the automatic runtime of the site's JSX import source
      jsx: false,
      jsxRuntime: "automatic",
      jsxImportSource: config.jsxImportSource || "react",
      development: this.development,
      providerImportSource: this.options.provider || undefined,
      remarkPlugins: [
        ...(mdxOptions.remarkPlugins ?? []),
        remarkCollectTocHeadings,
        // (before the other plugins change the images, gatsby-remark-images above all)
        remarkUnwrapImages,
        [remarkPathPrefix, { pathPrefix: this.helpers.pathPrefix }],
        ...gatsbyRemarkParserPlugins(remarkPlugins),
        ...gatsbyRemarkPlugins(remarkPlugins, this.helpers),
        remarkCollectHeadings,
        remarkMdxHtml,
      ] as any,
      rehypePlugins: [...(mdxOptions.rehypePlugins ?? []), rehypeCollectText] as any,
      remarkRehypeOptions: {
        ...mdxOptions.remarkRehypeOptions,
        passThrough: [...(mdxOptions.remarkRehypeOptions?.passThrough ?? []), "element"],
      },
    })
    processor.freeze()
    this.processors.set(format, processor)
    return processor
  }

  /**
   * Compiles a file's contents (frontmatter and all), or gets them from the cache. `mdxNodeId`
   * is the file's Mdx node, for gatsby-remark plugins: without it, it is looked up in the cache.
   */
  compile(file: string, contents: string, mdxNodeId?: string): Promise<Compiled> {
    const key = crypto
      .createHash("sha256")
      .update(`${this.fingerprint}\0${file.replaceAll("\\", "/")}\0`)
      .update(contents)
      .digest("hex")
      .slice(0, 40)
    let result = this.memory.get(key)
    if (result) {
      // (most recently used last)
      this.memory.delete(key)
      this.memory.set(key, result)
      return result
    }
    result = this.compileUncached(key, file, contents, mdxNodeId)
    this.memory.set(key, result)
    result.catch(() => this.memory.delete(key))
    if (this.memory.size > MEMORY_ENTRIES) this.memory.delete(this.memory.keys().next().value!)
    return result
  }

  /** reads and compiles a file (see `compile`) */
  async compileFile(file: string, mdxNodeId?: string): Promise<Compiled> {
    return this.compile(file, await fs.promises.readFile(file, "utf8"), mdxNodeId)
  }

  private async compileUncached(
    key: string,
    file: string,
    contents: string,
    mdxNodeId: string | undefined,
  ): Promise<Compiled> {
    const cacheKey = `goatly-mdx-compiled>>>${key}`
    const cached = (await this.helpers.cache.get(cacheKey)) as Compiled | undefined
    if (cached?.code !== undefined) return cached
    const id = mdxNodeId ?? (await this.helpers.cache.get(fileToMdxKey(file)))
    const vfile = new VFile({ value: splitFrontmatter(contents).source, path: file })
    ;(vfile.data as FileData).mdxNodeId = typeof id === "string" ? id : undefined
    const output = await this.processor(this.formatOf(file)).process(vfile)
    const meta = metadataOf(output)
    const compiled: Compiled = {
      code: String(output.value),
      meta: {
        excerpt: meta.excerpt ?? null,
        tocHeadings: meta.tocHeadings ?? [],
        headings: meta.headings ?? [],
        words: meta.words ?? 0,
      },
    }
    await this.helpers.cache.set(cacheKey, compiled)
    return compiled
  }
}

/** a compile error with the file and its place, for goatly's reports and the error overlay */
export function compileError(file: string, error: any): Error {
  const place = error?.place ?? error?.position
  const start = place?.start ?? place
  const where = start?.line ? `:${start.line}${start.column ? `:${start.column}` : ""}` : ""
  const reason = error?.reason ?? error?.message ?? String(error)
  const result = new Error(`MDX: ${reason} in ${file}${where}`, { cause: error })
  if (start?.line) (result as any).loc = { file, line: start.line, column: (start.column ?? 1) - 1 }
  ;(result as any).id = file
  return result
}

/**
 * The module that preprocessSource gives goatly's query extraction for an MDX file: the file
 * compiled with no plugins (its `export const query = graphql…` is all the extraction reads).
 */
let bareProcessor: ReturnType<typeof createProcessor> | undefined
export async function compileForExtraction(file: string, contents: string): Promise<string> {
  bareProcessor ??= createProcessor({ jsx: true, format: "mdx" })
  const output = await bareProcessor.process(
    new VFile({ value: splitFrontmatter(contents).source, path: file }),
  )
  return String(output.value)
}
