import type { HeadFC } from "gatsby"
import Header from "../components/header"

export default function NotFound() {
  return (
    <main>
      <Header />
      <h1>Not found (Gatsby)</h1>
    </main>
  )
}

export const Head: HeadFC = () => <title>Not found</title>
