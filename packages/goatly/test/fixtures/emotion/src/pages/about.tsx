/// <reference types="@emotion/react/types/css-prop" />
// (the types of the css prop, for sites that don't set jsxImportSource for TypeScript)
import * as React from "react"
import styled from "@emotion/styled"

const Title = styled.h1`
  color: teal;
`

export default function AboutPage() {
  return (
    <main>
      <Title>About</Title>
      <p id="about" css={{ color: "darkblue" }}>
        A TypeScript page with the css prop
      </p>
    </main>
  )
}
