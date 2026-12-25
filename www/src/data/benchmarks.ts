// The numbers of the benchmarks page.
import installSize from "./install-size.json"

export interface Measured {
  name: string
  note?: string
  gatsby: number
  /** goatly on Node and on Bun: the value, and Gatsby's divided by it (before rounding) */
  node: [value: number, factor: number]
  bun: [value: number, factor: number]
}

/**
 * docs/benchmarks.md, "The Markdown site": 21,022 pages, goatly 0.4.0, seconds, and how much faster
 * than Gatsby that is
 */
export const MARKDOWN_BUILDS = [
  {
    name: "Cold build",
    note: "no .cache, no public",
    gatsby: 125.2,
    node: [44.2, 2.8],
    bun: [35.7, 3.5],
  },
  { name: "Warm build", note: "nothing changed", gatsby: 23.6, node: [4.3, 5.4], bun: [3.1, 7.7] },
  { name: "Warm build", note: "one post edited", gatsby: 31.0, node: [7.7, 4.0], bun: [6.0, 5.1] },
  { name: "Warm build", note: "template edited", gatsby: 34.1, node: [6.3, 5.4], bun: [5.2, 6.6] },
] satisfies Measured[]

/** the same run: the peak memory of the cold build, in MB (PSS) */
export const MARKDOWN_MEMORY: Measured = {
  name: "Cold build",
  gatsby: 4245,
  node: [1579, 2.7],
  bun: [1592, 2.7],
}

/**
 * docs/benchmarks.md, "Install size": a fresh npm install with React 18 and npm audit.
 * scripts/install-size.mjs measures it and writes install-size.json after each release.
 */
export const INSTALL = {
  gatsby: { ...installSize.gatsby, megabytes: Math.round(installSize.gatsby.bytes / 1e6) },
  goatly: { ...installSize.goatly, megabytes: Math.round(installSize.goatly.bytes / 1e6) },
  /** such as "13 December 2026" */
  on: new Date(installSize.date).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }),
}

/**
 * goatly-monitor, data/<site>/goatly-0.5.0.json: the median build times in seconds of Gatsby and of
 * goatly 0.5.0, on Node
 */
export const REAL_SITES = [
  {
    name: "freeCodeCamp",
    url: "https://www.freecodecamp.org/learn",
    pages: 19533,
    cold: { gatsby: 257.36, goatly: 29.81 },
    warm: { gatsby: 76.88, goatly: 17.45 },
  },
  {
    name: "Jenkins plugin site",
    url: "https://plugins.jenkins.io",
    pages: 10930,
    cold: { gatsby: 97.13, goatly: 36.19 },
    warm: { gatsby: 58.94, goatly: 16.64 },
  },
  {
    name: "PostHog",
    url: "https://posthog.com",
    pages: 3866,
    cold: { gatsby: 637.9, goatly: 195.97 },
    warm: { gatsby: 260.68, goatly: 85.28 },
  },
  {
    name: "eBPF",
    url: "https://ebpf.io",
    pages: 2280,
    cold: { gatsby: 207.46, goatly: 106.39 },
    warm: { gatsby: 28.63, goatly: 8.13 },
  },
  {
    name: "TypeScript",
    url: "https://www.typescriptlang.org",
    pages: 384,
    cold: { gatsby: 240.43, goatly: 131.7 },
    warm: { gatsby: 19.39, goatly: 6.97 },
  },
  {
    name: "Helsinki Design System",
    url: "https://hds.hel.fi",
    pages: 275,
    cold: { gatsby: 69.89, goatly: 10.26 },
    warm: { gatsby: 50.88, goatly: 6.69 },
  },
  {
    name: "CMS Design System",
    url: "https://design.cms.gov",
    pages: 133,
    cold: { gatsby: 72.51, goatly: 12.02 },
    warm: { gatsby: 16.66, goatly: 7.26 },
  },
]
