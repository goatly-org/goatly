import { Helmet } from "react-helmet-async"

export default function About() {
  return (
    <main>
      <Helmet>
        <title>About from Helmet</title>
      </Helmet>
      <h1>About</h1>
    </main>
  )
}
