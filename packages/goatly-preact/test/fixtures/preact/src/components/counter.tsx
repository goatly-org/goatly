import { useState } from "react"

/** state that Fast Refresh keeps when the component is edited (develop test) */
export default function Counter() {
  const [count, setCount] = useState(0)
  return (
    <button id="counter" type="button" onClick={() => setCount(count + 1)}>
      Count: {count}
    </button>
  )
}
