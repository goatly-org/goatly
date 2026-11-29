import * as React from "react"
import { useState } from "react"
import { Layout, Title } from "../components/layout"

// the css prop without a jsx pragma: gatsby-plugin-emotion makes it work in every file
export default function IndexPage() {
  const [count, setCount] = useState(0)
  return (
    <Layout>
      <Title>Hello emotion</Title>
      <p id="intro" css={{ color: "darkgreen", fontWeight: 700 }}>
        Styled with the css prop
      </p>
      <button
        id="count"
        css={(theme) => ({ color: theme.colors.text })}
        onClick={() => setCount(count + 1)}
      >
        Clicked {count}
      </button>
    </Layout>
  )
}
