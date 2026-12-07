import { Link, type HeadFC } from "goatly"
import { link } from "../components/layout"

export default function NotFoundPage() {
  return (
    <main className="mx-auto max-w-5xl px-6 py-24 text-center">
      <h1 className="mb-4 font-display text-4xl font-extrabold tracking-tight">
        This page wandered off.
      </h1>
      <p className="mb-12 text-slate dark:text-horn">
        <Link to="/" className={link}>
          Back to the homepage
        </Link>
      </p>
    </main>
  )
}

export const Head: HeadFC = () => <title>Not found | goatly</title>
