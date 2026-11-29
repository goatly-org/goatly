import { Link, graphql, type HeadFC, type PageProps, type ResultOf } from "gatsby"
import { GatsbyImage, StaticImage, getImage } from "gatsby-plugin-image"

export default function IndexPage({ data }: PageProps<ResultOf<typeof query>>) {
  return (
    <main
      style={{ fontFamily: "system-ui, sans-serif", maxWidth: 960, margin: "0 auto", padding: 16 }}
    >
      <header style={{ display: "flex", alignItems: "center", gap: 12 }}>
        {/* StaticImage: a fixed image, processed at build time from its props */}
        <StaticImage src="../images/icon.png" alt="" width={48} placeholder="none" />
        <h1>Gallery</h1>
        <Link to="/about/">About</Link>
      </header>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
          gap: 16,
        }}
      >
        {data.allFile.nodes.map((photo) => {
          // GatsbyImage: images from GraphQL (gatsby-transformer-sharp's gatsbyImageData, typed as
          // IGatsbyImageData from the GatsbyImageData scalar)
          const image = getImage(photo.childImageSharp)
          return (
            <figure key={photo.id} style={{ margin: 0 }}>
              <Link to={`/photos/${photo.name}/`}>
                {image && <GatsbyImage image={image} alt={photo.name ?? ""} />}
              </Link>
              <figcaption>{photo.name}</figcaption>
            </figure>
          )
        })}
      </div>
    </main>
  )
}

export const Head: HeadFC = () => <title>Gallery</title>

export const query = graphql(`
  query IndexPage {
    allFile(filter: { sourceInstanceName: { eq: "photos" } }, sort: { name: ASC }) {
      nodes {
        id
        name
        childImageSharp {
          gatsbyImageData(width: 600, placeholder: BLURRED, formats: [AUTO, WEBP, AVIF])
        }
      }
    }
  }
`)
