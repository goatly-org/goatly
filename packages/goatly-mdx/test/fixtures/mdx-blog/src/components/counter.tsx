import * as React from "react"

/** a component the MDX file imports itself (hydrated: the button counts clicks) */
export function Counter({ start = 0 }: { start?: number }) {
  const [count, setCount] = React.useState(start)
  return (
    <button type="button" className="counter" onClick={() => setCount((c) => c + 1)}>
      Clicked {count} times
    </button>
  )
}
