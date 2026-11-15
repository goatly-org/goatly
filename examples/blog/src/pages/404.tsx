import type { HeadFC } from "gatsby"

export default function NotFoundPage() {
  return (
    <section>
      <h1>Page not found</h1>
      <p>Sorry, this page does not exist.</p>
    </section>
  )
}

export const Head: HeadFC = () => <title>Not found</title>
