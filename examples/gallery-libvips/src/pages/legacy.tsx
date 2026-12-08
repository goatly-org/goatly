import { Link, graphql, type HeadFC, type PageProps, type ResultOf } from "gatsby"

// gatsby-transformer-sharp's other fields (fixed, fluid, resize, original), as Gatsby 2 sites and
// plugins such as gatsby-image query them
export default function LegacyPage({ data }: PageProps<ResultOf<typeof query>>) {
  const sharp = data.file!.childImageSharp!
  return (
    <main
      style={{ fontFamily: "system-ui, sans-serif", maxWidth: 960, margin: "0 auto", padding: 16 }}
    >
      <Link to="/">Gallery</Link>
      <h1>fixed, fluid, resize and original</h1>
      <h2>fixed</h2>
      <img
        id="fixed"
        src={sharp.fixed!.src}
        srcSet={sharp.fixed!.srcSet}
        width={sharp.fixed!.width}
        height={sharp.fixed!.height}
        style={{ backgroundImage: `url(${sharp.fixed!.base64})`, backgroundSize: "cover" }}
        alt=""
      />
      <h2>fluid</h2>
      <picture>
        {sharp.fluid!.srcSetWebp && (
          <source type="image/webp" srcSet={sharp.fluid!.srcSetWebp} sizes={sharp.fluid!.sizes} />
        )}
        <img
          id="fluid"
          src={sharp.fluid!.src}
          srcSet={sharp.fluid!.srcSet}
          sizes={sharp.fluid!.sizes}
          style={{ width: "100%", aspectRatio: sharp.fluid!.aspectRatio }}
          alt=""
        />
      </picture>
      <h2>resize (duotone, PNG)</h2>
      <img
        id="resize"
        src={sharp.resize!.src!}
        width={sharp.resize!.width!}
        height={sharp.resize!.height!}
        alt=""
      />
      <h2>original</h2>
      <a id="original" href={sharp.original!.src!}>
        {sharp.original!.width}×{sharp.original!.height}
      </a>
    </main>
  )
}

export const Head: HeadFC = () => <title>fixed, fluid, resize and original</title>

export const query = graphql(`
  query LegacyPage {
    file(sourceInstanceName: { eq: "photos" }, name: { eq: "forest" }) {
      childImageSharp {
        fixed(width: 200, height: 150, cropFocus: ATTENTION) {
          base64
          width
          height
          src
          srcSet
        }
        fluid(maxWidth: 640, quality: 70, srcSetBreakpoints: [320, 480]) {
          aspectRatio
          src
          srcSet
          srcSetWebp
          sizes
        }
        resize(
          width: 240
          toFormat: PNG
          duotone: { highlight: "#f0e68c", shadow: "#192550", opacity: 80 }
        ) {
          src
          width
          height
        }
        original {
          src
          width
          height
        }
      }
    }
  }
`)
