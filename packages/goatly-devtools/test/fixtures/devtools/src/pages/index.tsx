import { graphql, type PageProps } from "gatsby"

export default function Index({ data }: PageProps<{ allThing: { totalCount: number } }>) {
  return (
    <main>
      <h1>DevTools fixture</h1>
      <p id="things">{data.allThing.totalCount} things</p>
    </main>
  )
}

export const query = graphql`
  {
    allThing {
      totalCount
    }
  }
`

export const Head = () => <title>DevTools fixture</title>
