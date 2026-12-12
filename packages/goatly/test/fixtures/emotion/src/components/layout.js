import * as React from "react"
import { Global, ThemeProvider, css, keyframes } from "@emotion/react"
import styled from "@emotion/styled"

const theme = { colors: { primary: "rebeccapurple", text: "#111111" } }

const fadeIn = keyframes`
  from { opacity: 0; }
  to { opacity: 1; }
`

export const Title = styled.h1`
  color: ${(p) => p.theme.colors.primary};
  animation: ${fadeIn} 1s ease-in;
`

const Card = styled.article({ padding: 16, border: "1px solid #dddddd" })

// a component selector: needs the `target` class @emotion/babel-plugin gives styled components
export const Wrapper = styled.div`
  max-width: 640px;
  ${Card} {
    margin-bottom: 24px;
  }
`

const linkStyle = css`
  text-decoration: underline dotted;
`

export function Layout({ children }) {
  return (
    <ThemeProvider theme={theme}>
      <Global styles={{ body: { margin: 0, fontFamily: "Georgia, serif" } }} />
      <Wrapper>
        <Card>{children}</Card>
        <a css={linkStyle} href="/about/">
          About
        </a>
      </Wrapper>
    </ThemeProvider>
  )
}
