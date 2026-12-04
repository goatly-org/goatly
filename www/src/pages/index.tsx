import type { HeadFC } from "goatly"
import { GoatScene } from "../components/goat"
import { GITHUB, link } from "../components/layout"

const commands = ["npm install goatly react react-dom", "npx goatly develop"]

const points = [
  {
    title: "Keep what works",
    text: "goatly implements Gatsby 5's Node, SSR and Browser APIs with the same signatures. Your pages, GraphQL queries and unmodified npm plugins keep building. No rewrite.",
  },
  {
    title: "On today's tools",
    text: "Vite 8 with Rolldown, oxc instead of Babel, React 18 or 19, TypeScript and ESM config files, Node 22+ or Bun. 51 packages instead of 1,345, 0 audit warnings.",
  },
  {
    title: "A smoother way out",
    text: "Once your site builds on Vite, ESM and React 19, it stands on the same ground as Astro, React Router or TanStack Start. Move when you are ready, one piece at a time.",
  },
]

export default function IndexPage() {
  return (
    <main>
      {/* the goat and the headline stay pinned while the goat climbs into the header (global.css) */}
      <section className="hero" data-climb-hero>
        <div className="hero-stage sticky flex flex-col items-center text-center">
          <div className="hero-spacer-top" />
          <div className="flex flex-col items-center">
            <svg
              viewBox="20 20 160 170"
              className="hero-goat goat-idle goat-hat-drop goat-tip mb-4 overflow-visible"
              role="img"
              aria-label="goatly: a goat in a yellow hard hat"
            >
              <GoatScene variant="sink" outline />
            </svg>
            {/* always two lines: the height of the hero is calculated from it (global.css) */}
            <h1 className="hero-headline font-extrabold tracking-tighter">
              <span className="block whitespace-nowrap">Your Gatsby site has</span>
              <span className="block whitespace-nowrap">
                <span className="bg-linear-to-b from-transparent from-60% to-hat to-60% px-[0.1em] dark:to-hat-shade">
                  more years
                </span>{" "}
                in it.
              </span>
            </h1>
          </div>
          <div className="hero-spacer-bottom" />
        </div>
      </section>

      <section className="mx-auto flex max-w-2xl flex-col items-center pt-5 pb-16 text-center">
        <p className="reveal mb-8 text-xl/relaxed text-slate dark:text-horn">
          goatly is a Gatsby-compatible static site generator on a modern toolchain. Swap the engine
          under your existing site, keep shipping, and choose your next framework on your own
          schedule.
        </p>
        <pre className="reveal mb-8 w-full max-w-md overflow-x-auto rounded-xl border border-ear bg-charcoal px-5 py-4 text-left text-[0.95rem] text-cream dark:border-edge">
          <code>
            {commands.map((c) => (
              <span key={c} className="block">
                <span className="text-horn select-none">$ </span>
                {c}
              </span>
            ))}
          </code>
        </pre>
        <p className="reveal flex flex-wrap items-center justify-center gap-6">
          <a
            href={GITHUB}
            className="rounded-full bg-hat px-6 py-3 font-bold text-charcoal shadow-[inset_0_-3px_0_var(--color-hat-shade)] hover:bg-hat-shade focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-hat"
          >
            Get started on GitHub
          </a>
          <a href={`${GITHUB}#readme`} className={link}>
            Read the docs
          </a>
        </p>
      </section>

      <section className="grid gap-5 pt-4 pb-8 md:grid-cols-3">
        {points.map((p) => (
          <article
            key={p.title}
            className="rounded-2xl border border-ear bg-paper p-6 dark:border-edge dark:bg-shadow"
          >
            <h2 className="mb-2 text-lg font-bold tracking-tight">{p.title}</h2>
            <p className="text-slate dark:text-horn">{p.text}</p>
          </article>
        ))}
      </section>

      <p className="mb-12 text-center text-sm text-slate dark:text-horn">
        Static sites only (SSG). No SSR, DSG or Functions at runtime. This page is built with
        goatly, rendered with TanStack Redact and styled with Tailwind CSS.
      </p>
    </main>
  )
}

export const Head: HeadFC = () => (
  <>
    <title>goatly: a longer life for Gatsby sites</title>
    <meta
      name="description"
      content="Run your existing Gatsby site on Vite, oxc and React 19, and move to another framework when you are ready."
    />
    <meta name="theme-color" content="#1E2227" />
    <link rel="icon" href="/favicon.ico" sizes="48x48" />
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <link rel="manifest" href="/site.webmanifest" />
  </>
)
