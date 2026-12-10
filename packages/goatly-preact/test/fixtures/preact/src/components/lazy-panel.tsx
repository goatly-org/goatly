import { useId, useState } from "react"

export default function LazyPanel() {
  const id = useId()
  const [count, setCount] = useState(0)
  return (
    <section id="lazy-panel">
      <label htmlFor={id}>Lazy input</label>
      <input id={id} />
      <button id="lazy-button" type="button" onClick={() => setCount(count + 1)}>
        Clicked {count} times
      </button>
    </section>
  )
}
