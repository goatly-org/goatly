import { GITHUB, link } from "../components/layout"
import { container, Mark, nth } from "../components/section"

export function CtaSection() {
  return (
    <section className={`${container} pt-16 pb-28 text-center md:pt-24 md:pb-40`}>
      <div data-reveal="" className="flex flex-col items-center">
        <h2 className="rise font-display text-[clamp(2.25rem,7vw,4.5rem)] leading-none font-extrabold tracking-tight text-balance">
          Give your site <Mark>more years.</Mark>
        </h2>
        <p className="rise mt-12 flex flex-wrap items-center justify-center gap-6" style={nth(1)}>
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
