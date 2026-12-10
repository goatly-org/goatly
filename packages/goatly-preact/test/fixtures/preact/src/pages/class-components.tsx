import { Component, type ErrorInfo, type ReactNode } from "react"
import type { HeadFC } from "gatsby"

class Boundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null }
  static getDerivedStateFromError(error: Error) {
    return { error: error.message }
  }
  componentDidCatch(error: Error, _info: ErrorInfo) {
    ;(window as any).__caughtByBoundary = error.message
  }
  render() {
    return this.state.error ? <p id="boundary">Caught: {this.state.error}</p> : this.props.children
  }
}

function Thrower(): ReactNode {
  // only in the browser: the server renders the button
  if (typeof window !== "undefined" && (window as any).__throw) throw new Error("boom")
  return (
    <button
      id="throw"
      type="button"
      onClick={() => {
        ;(window as any).__throw = true
        ;(window as any).__rerender()
      }}
    >
      Throw
    </button>
  )
}

class Lifecycle extends Component<{}, { mounted: boolean; n: number }> {
  state = { mounted: false, n: 0 }
  rerender = () => this.setState(({ n }) => ({ n: n + 1 }))
  componentDidMount() {
    ;(window as any).__rerender = this.rerender
    // (what the test checks: componentDidMount runs, and the update it makes renders)
    // oxlint-disable-next-line react/no-did-mount-set-state
    this.setState({ mounted: true })
  }
  render() {
    return (
      <div>
        <p id="mounted">{this.state.mounted ? "mounted" : "server"}</p>
        <Boundary key={this.state.n}>
          <Thrower />
        </Boundary>
      </div>
    )
  }
}

/** class components: lifecycle methods and an error boundary */
export default function ClassComponents() {
  return (
    <main>
      <h1>Class components</h1>
      <Lifecycle />
    </main>
  )
}

export const Head: HeadFC = () => <title>Class components</title>
