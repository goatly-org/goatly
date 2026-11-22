import type {
  ComponentState,
  FlattenedPlugin,
  Job,
  Node,
  NormalizedConfig,
  Page,
  ProgramState,
  Redirect,
  StaticQueryState,
} from "../types"

export interface SchemaCustomizationState {
  types: Array<{ typeOrTypeDef: unknown; plugin?: { name: string } }>
  fieldExtensions: Record<string, any>
  thirdPartySchemas: unknown[]
  printConfig: null | Record<string, unknown>
  context: Record<string, unknown>
  composer: unknown
}

export interface State {
  program: ProgramState
  config: NormalizedConfig
  flattenedPlugins: FlattenedPlugin[]
  pages: Map<string, Page>
  components: Map<string, ComponentState>
  staticQueryComponents: Map<string, StaticQueryState>
  redirects: Redirect[]
  status: {
    plugins: Record<string, Record<string, unknown>>
    PLUGINS_HASH: string
    LAST_NODE_COUNTER: number
  }
  schema: unknown
  schemaCustomization: SchemaCustomizationState
  inferenceMetadata: { step: string; typeMap: Record<string, unknown> }
  webpack: Record<string, unknown>
  babelrc: {
    stages: Record<string, { plugins: any[]; presets: any[]; options: Record<string, unknown> }>
  }
  jobsV2: { incomplete: Map<string, { job: Job }>; complete: Map<string, { result: unknown }> }
  requestHeaders: Map<string, Record<string, string>>
  statefulSourcePlugins: Set<string>
  /** node ids touched during the current sourcing run (stale node GC) */
  nodesTouched: Set<string>
  /**
   * Every node, for plugins poking at legacy (Gatsby < 3) state: made from the datastore when it is
   * read (see legacy-nodes.ts), a snapshot that doesn't change with later node actions.
   * @deprecated read nodes from the datastore (`getNode`, `getNodes`, `getNodesByType`)
   */
  readonly nodes: ReadonlyMap<string, Node>
}

/** the state as the process starts, without `nodes` (a getter, see withLegacyNodes) */
export function initialState(): Omit<State, "nodes"> {
  return {
    program: {
      directory: process.cwd(),
      command: "build",
      sitePackageJson: {},
      prefixPaths: false,
      host: "localhost",
      port: 8000,
      extensions: [".mjs", ".js", ".jsx", ".wasm", ".json", ".tsx", ".ts"],
      browserslist: [],
      publicDir: "",
      cacheDir: "",
    },
    config: {
      siteMetadata: {},
      plugins: [],
      pathPrefix: "",
      assetPrefix: "",
      trailingSlash: "always",
      polyfill: false,
      jsxRuntime: "automatic",
      graphqlTypegen: false,
      flags: {},
      mapping: {},
      headers: [],
    },
    flattenedPlugins: [],
    pages: new Map(),
    components: new Map(),
    staticQueryComponents: new Map(),
    redirects: [],
    status: { plugins: {}, PLUGINS_HASH: "", LAST_NODE_COUNTER: 0 },
    schema: null,
    schemaCustomization: {
      types: [],
      fieldExtensions: {},
      thirdPartySchemas: [],
      printConfig: null,
      context: {},
      composer: null,
    },
    inferenceMetadata: { step: "initialBuild", typeMap: {} },
    webpack: {},
    babelrc: { stages: {} },
    jobsV2: { incomplete: new Map(), complete: new Map() },
    requestHeaders: new Map(),
    statefulSourcePlugins: new Set(),
    nodesTouched: new Set(),
  }
}
