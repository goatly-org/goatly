export default function HeaderSlice({ sliceContext }: { sliceContext: { greeting: string } }) {
  return <header data-testid="slice">{sliceContext.greeting}</header>
}
