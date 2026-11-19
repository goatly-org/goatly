import { Component, useState, type ReactNode } from "react"
import type { HeadFC } from "gatsby"

/** error boundaries and the onCaughtError / onUncaughtError browser APIs (see gatsby-browser.tsx) */
class Boundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  render() {
    if (this.state.error) return <p id="caught">caught: {this.state.error.message}</p>
    return this.props.children
  }
}

/** throws once clicked: a boundary catches the error, without one React unmounts the app */
function Throws({ id, message }: { id: string; message: string }) {
  const [thrown, setThrown] = useState(false)
  if (thrown) throw new Error(message)
  return (
    <button id={id} type="button" onClick={() => setThrown(true)}>
      {message}
    </button>
  )
}

export default function Errors() {
  return (
    <main>
      <h1>Errors</h1>
      <Boundary>
        <Throws id="throw-caught" message="caught render error" />
      </Boundary>
      <Throws id="throw-uncaught" message="uncaught render error" />
    </main>
  )
}

export const Head: HeadFC = () => <title>Errors</title>
