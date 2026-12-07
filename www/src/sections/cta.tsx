import { GoatScene } from "../components/goat"
import { GITHUB, link } from "../components/layout"
import { container, Mark, nth } from "../components/section"

export function CtaSection() {
  return (
    <section className={`${container} pt-12 pb-28 text-center md:pb-40`}>
      <div data-reveal="" className="flex flex-col items-center">
        <svg
          viewBox="0 0 200 200"
          className="rise goat-idle goat-tip mb-10 w-28 md:w-36"
          role="img"
          aria-label="goatly"
        >
          <GoatScene variant="static" tile />
        </svg>
        <h2
          className="rise font-display text-[clamp(2.25rem,7vw,4.5rem)] leading-none font-extrabold tracking-tight text-balance"
          style={nth(1)}
        >
          Give your site <Mark>more years.</Mark>
        </h2>
        <p className="rise mt-12 flex flex-wrap items-center justify-center gap-6" style={nth(2)}>
          <a href={GITHUB} className="button">
            Get started on GitHub
          </a>
          <a href={`${GITHUB}#readme`} className={link}>
            Read the docs
          </a>
        </p>
      </div>
    </section>
  )
}
