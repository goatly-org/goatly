import { Actions } from "../components/actions"
import { container, nth } from "../components/section"

/** the end of the page, a yellow sign: the invitation to try it, and the links of the hero again */
export function CtaSection() {
  return (
    <section className={`${container} pb-28 md:pb-40`}>
      <div data-reveal="" className="closing">
        <h2 className="signage closing-title rise text-balance">Try it on your site.</h2>
        <p className="closing-text rise" style={nth(1)}>
          If your site uses something goatly does not support, the build tells you what to change.
        </p>
        <Actions className="rise" style={nth(2)} />
      </div>
    </section>
  )
}
