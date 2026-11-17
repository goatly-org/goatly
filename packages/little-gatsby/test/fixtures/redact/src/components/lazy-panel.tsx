import { useId, useState } from "react"

export default function LazyPanel() {
  const id = useId()
  const [count, setCount] = useState(0)
  return (
    <section id="lazy-panel">
      {/* a resource Redact hoists, found while the boundary was suspended */}
      <link rel="stylesheet" href="/lazy.css" precedence="default" />
      <label htmlFor={id}>Lazy input</label>
      <input id={id} />
      <button id="lazy-button" onClick={() => setCount(count + 1)}>
        Clicked {count} times
      </button>
    </section>
  )
}
