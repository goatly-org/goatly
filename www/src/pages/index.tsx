import { withPrefix, type HeadFC } from "goatly"
import { GoatScene } from "../components/goat"
import { GITHUB, link } from "../components/layout"
import { container, Mark } from "../components/section"
import { Terminal, type TerminalSession } from "../components/terminal"
import { CtaSection } from "../sections/cta"
import { EngineSection } from "../sections/engine"
import { InstallSection } from "../sections/install"
import { SpeedSection } from "../sections/speed"
import { TrailSection } from "../sections/trail"

// who sets goatly up: the commands to type, or a prompt for a coding agent
const sessions: TerminalSession[] = [
  {
    name: "Human",
    prompt: "$",
    lines: ["npm install goatly react react-dom", "npx goatly develop"],
  },
  {
    name: "Agent",
    prompt: ">",
    message: true,
    lines: ["Migrate this Gatsby site to goatly.", "Docs: github.com/goatly-org/goatly"],
  },
]

export default function IndexPage() {
  return (
    <main>
      <div className={container}>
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
              <h1 className="hero-headline font-display font-extrabold tracking-tight">
                <span className="block whitespace-nowrap">Your Gatsby site has</span>
                <span className="block whitespace-nowrap">
                  <Mark>more years</Mark> in it.
                </span>
              </h1>
            </div>
            <div className="hero-spacer-bottom" />
            <svg viewBox="0 0 24 24" className="hero-cue" aria-hidden="true">
              <path d="M5 9 L12 16 L19 9" />
            </svg>
          </div>
        </section>

        <section className="mx-auto flex max-w-2xl flex-col items-center pt-8 pb-12 text-center md:pb-16">
          <Terminal sessions={sessions} className="reveal mb-10 w-full max-w-md" />
          <p className="reveal flex flex-wrap items-center justify-center gap-6">
            <a href={GITHUB} className="button">
              Get started on GitHub
            </a>
            <a href={`${GITHUB}#readme`} className={link}>
              Read the docs
            </a>
          </p>
        </section>
      </div>

      <InstallSection />
      <SpeedSection />
      <EngineSection />
      <TrailSection />
      <CtaSection />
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
    <link rel="icon" href={withPrefix("/favicon.ico")} sizes="48x48" />
    <link rel="icon" href={withPrefix("/favicon.svg")} type="image/svg+xml" />
    <link rel="apple-touch-icon" href={withPrefix("/apple-touch-icon.png")} />
    <link rel="manifest" href={withPrefix("/site.webmanifest")} />
  </>
)
