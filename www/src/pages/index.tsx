import { withPrefix, type HeadFC } from "goatly"
import { Actions } from "../components/actions"
import { GoatScene } from "../components/goat"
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
            {/* design C: a mountain range along the foot of the hero (styles/designs/c.css) */}
            <svg
              viewBox="0 0 1440 220"
              preserveAspectRatio="xMidYMax slice"
              className="hero-ridge"
              aria-hidden="true"
            >
              <path
                className="ridge-far"
                d="M0 220 V128 L96 78 L176 120 L300 44 L420 132 L520 96 L610 150 L720 118 L820 160 L940 92 L1040 148 L1150 58 L1270 140 L1360 96 L1440 132 V220 Z"
              />
              <path
                className="ridge-near"
                d="M0 220 V176 L110 122 L200 178 L290 150 L400 200 L560 184 L720 206 L880 186 L1010 204 L1120 160 L1210 196 L1330 126 L1440 178 V220 Z"
              />
            </svg>
            <div className="hero-spacer-top" />
            <div className="hero-body">
              <svg
                viewBox="20 20 160 170"
                className="hero-goat goat-idle goat-hat-drop goat-tip overflow-visible"
                role="img"
                aria-label="goatly: a goat in a yellow hard hat"
              >
                <GoatScene variant="sink" outline />
              </svg>
              <div className="hero-copy">
                {/* always two lines: the height of the hero is calculated from it (global.css) */}
                <h1 className="hero-headline font-display font-extrabold tracking-tight">
                  <span className="block whitespace-nowrap">Your Gatsby site has</span>
                  <span className="block whitespace-nowrap">
                    <Mark>more years</Mark> in it.
                  </span>
                </h1>
                <p className="hero-lede">
                  Run your existing Gatsby site on Vite, oxc and React&nbsp;19, and move to another
                  framework when you are ready.
                </p>
                {/* design C: the links are part of the hero */}
                <Actions className="hero-actions" />
              </div>
            </div>
            <div className="hero-spacer-bottom" />
            <svg viewBox="0 0 24 24" className="hero-cue" aria-hidden="true">
              <path d="M5 9 L12 16 L19 9" />
            </svg>
          </div>
        </section>

        <section className="hero-after mx-auto flex max-w-2xl flex-col items-center pt-8 pb-12 text-center md:pb-16">
          <Terminal sessions={sessions} className="reveal mb-10 w-full max-w-md" />
          <Actions className="reveal" />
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
