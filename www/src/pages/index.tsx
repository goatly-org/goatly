import type { HeadFC } from "gatsby"
import wordmarkLight from "../../../assets/brand/logo/goatly-wordmark-light.svg"
import wordmarkDark from "../../../assets/brand/logo/goatly-wordmark-dark.svg"
import hatDrop from "../../../assets/brand/motion/goatly-hat-drop.svg"
import "../styles/global.css"

const GITHUB = "https://github.com/goatly-org/goatly"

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
    <>
      <header className="bar">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcSet={wordmarkDark} />
          <img src={wordmarkLight} alt="goatly" height={36} width={142} />
        </picture>
        <a href={GITHUB}>GitHub</a>
      </header>

      <main>
        <section className="hero">
          <img src={hatDrop} alt="" width={112} height={112} className="goat" />
          <h1>
            Your Gatsby site has <span>more years</span> in it.
          </h1>
          <p className="lede">
            goatly is a Gatsby-compatible static site generator on a modern toolchain. Swap the
            engine under your existing site, keep shipping, and choose your next framework on your
            own schedule.
          </p>
          <pre>
            <code>npm install gatsby@npm:goatly react@19 react-dom@19</code>
          </pre>
          <p className="actions">
            <a className="button" href={GITHUB}>
              Get started on GitHub
            </a>
            <a href={`${GITHUB}#readme`}>Read the docs</a>
          </p>
        </section>

        <section className="points">
          {points.map((p) => (
            <article key={p.title}>
              <h2>{p.title}</h2>
              <p>{p.text}</p>
            </article>
          ))}
        </section>

        <p className="note">Static sites only (SSG). No SSR, DSG or Functions at runtime.</p>
      </main>

      <footer>
        Built with goatly · <a href={GITHUB}>goatly-org/goatly</a> · MIT
      </footer>
    </>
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
