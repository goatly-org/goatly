/** @jsx jsx */
// oxlint-disable-next-line no-unused-vars -- the pragma uses it
import { jsx } from "theme-ui"

// the classic pragma that older theme-ui sites use (Gatsby's default JSX runtime is classic)
export default function AboutPage() {
  return (
    <main sx={{ p: 2 }}>
      <h1 id="about" sx={{ color: "primary", fontFamily: "body" }}>
        About
      </h1>
    </main>
  )
}
