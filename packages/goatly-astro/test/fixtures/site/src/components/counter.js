import { useState } from "react"
import { navigate } from "gatsby"

// JSX in a .js file, as Gatsby sites have it
export default function Counter({ label = "Count" }) {
  const [count, setCount] = useState(0)
  return (
    <p data-testid="greeting" data-greeting={process.env.GATSBY_GREETING}>
      <button type="button" data-testid="counter" onClick={() => setCount(count + 1)}>
        {label}: {count}
      </button>{" "}
      <button type="button" data-testid="go-legacy" onClick={() => navigate("/legacy/")}>
        Go to the legacy page
      </button>
    </p>
  )
}
