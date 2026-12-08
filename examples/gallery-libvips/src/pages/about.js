import { Link } from "gatsby"
import { StaticImage } from "gatsby-plugin-image"

// JSX in a .js file (the most common setup in Gatsby sites): StaticImage works here too, and
// imports of gatsby-plugin-image resolve to @goatly/image (code written for Gatsby is unchanged)
export default function AboutPage() {
  return (
    <main
      style={{ fontFamily: "system-ui, sans-serif", maxWidth: 960, margin: "0 auto", padding: 16 }}
    >
      <Link to="/">Gallery</Link>
      <h1>About</h1>
      <StaticImage
        src="../../content/photos/sea.jpg"
        alt="The sea"
        width={320}
        aspectRatio={1}
        transformOptions={{ grayscale: true }}
        placeholder="blurred"
      />
    </main>
  )
}

export const Head = () => <title>About</title>
