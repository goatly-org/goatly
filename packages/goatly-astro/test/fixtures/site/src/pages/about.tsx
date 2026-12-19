import type { HeadFC } from "gatsby"
import Header from "../components/header"

/** Migrated: astro/pages/about.astro answers /about/ now. (Kept to show which one wins.) */
export default function About() {
  return (
    <main>
      <Header />
      <h1>About (the Gatsby version)</h1>
    </main>
  )
}

export const Head: HeadFC = () => <title>About (Gatsby)</title>
