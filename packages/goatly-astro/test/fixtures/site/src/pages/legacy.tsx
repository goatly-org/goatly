import type { HeadFC } from "gatsby"
import Header from "../components/header"
import Counter from "../components/counter"

export default function Legacy() {
  return (
    <main>
      <Header />
      <h1>Legacy page</h1>
      <p>Still a Gatsby page.</p>
      <Counter label="Gatsby count" />
    </main>
  )
}

export const Head: HeadFC = () => <title>Legacy page</title>
