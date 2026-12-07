import { GITHUB, link } from "../components/layout"
import { container } from "../components/section"

/** the links of the hero again, at the end of the page */
export function CtaSection() {
  return (
    <section className={`${container} pb-28 text-center md:pb-40`}>
      <p data-reveal="" className="rise flex flex-wrap items-center justify-center gap-6">
        <a href={GITHUB} className="button">
          Get started on GitHub
        </a>
        <a href={`${GITHUB}#readme`} className={link}>
          Read the docs
        </a>
      </p>
    </section>
  )
}
