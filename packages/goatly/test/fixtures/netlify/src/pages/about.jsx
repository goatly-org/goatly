import * as React from "react"
import "./about.css"
// (larger than Vite's inline limit: a file in public/assets/)
import dots from "../images/dots.svg"

export default function About() {
  return (
    <main className="about">
      <h1>About</h1>
      <img src={dots} alt="" width="200" height="200" />
    </main>
  )
}
