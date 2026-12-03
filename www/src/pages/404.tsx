import { Link, type HeadFC } from "goatly"
import { link } from "../components/layout"

export default function NotFoundPage() {
  return (
    <main className="py-24 text-center">
      <h1 className="mb-4 text-4xl font-extrabold tracking-tighter">This page wandered off.</h1>
      <p className="mb-12 text-slate dark:text-horn">
        <Link to="/" className={link}>
          Back to the homepage
        </Link>
      </p>
    </main>
  )
}

export const Head: HeadFC = () => <title>Not found | goatly</title>
