import type { HeadFC } from "gatsby"

export default function NotFound() {
  return (
    <main>
      <h1>Not found</h1>
    </main>
  )
}

export const Head: HeadFC = () => <title>Not found</title>
