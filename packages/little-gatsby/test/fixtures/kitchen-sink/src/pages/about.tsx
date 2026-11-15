import { withPrefix } from "gatsby"

export default function About() {
  return <h1 data-prefixed={withPrefix("/x")}>About</h1>
}

export const Head = () => <title>About</title>
