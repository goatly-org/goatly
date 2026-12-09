import { Actions } from "../components/actions"
import { container, nth } from "../components/section"

/** the end of the page: what goatly is for, in a sentence, and the links of the hero again */
export function CtaSection() {
  return (
    <section className={`section-cta ${container} pb-28 md:pb-40`}>
      <div data-reveal="" className="closing">
        <h2 className="closing-title rise">Keep your Gatsby site running.</h2>
        <p className="closing-text rise" style={nth(1)}>
          On Vite, oxc and React 19, with your options open for what comes next.
        </p>
        <Actions className="rise" style={nth(2)} />
      </div>
    </section>
  )
}
