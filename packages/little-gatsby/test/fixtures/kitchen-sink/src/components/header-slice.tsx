export default function HeaderSlice({
  sliceContext,
  title,
}: {
  sliceContext: { greeting: string }
  title?: string
}) {
  return (
    <header data-testid="slice">
      {sliceContext.greeting} {title}
    </header>
  )
}
