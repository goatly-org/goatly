import { Link, graphql, type HeadProps, type PageProps, type ResultOf } from "gatsby"
import { GatsbyImage, getImage } from "gatsby-plugin-image"

// A page per photo (File System Route API): each page query gets its own gatsbyImageData, so the
// images are processed by the thread that runs the query (main thread or a query worker)
export default function PhotoPage({ data }: PageProps<ResultOf<typeof query>>) {
  const image = getImage(data.file!.childImageSharp)
  return (
    <main
      style={{ fontFamily: "system-ui, sans-serif", maxWidth: 960, margin: "0 auto", padding: 16 }}
    >
      <Link to="/">Gallery</Link>
      <h1>{data.file!.name}</h1>
      {image && <GatsbyImage image={image} alt={data.file!.name ?? ""} loading="eager" />}
    </main>
  )
}

export const Head = ({ data }: HeadProps<ResultOf<typeof query>>) => (
  <title>{data.file!.name}</title>
)

export const query = graphql(`
  query PhotoPage($id: String!) {
    file(id: { eq: $id }) {
      name
      childImageSharp {
        gatsbyImageData(layout: FULL_WIDTH, placeholder: DOMINANT_COLOR, breakpoints: [480, 960])
      }
    }
  }
`)
