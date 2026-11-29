export default function Header({ greeting, title }: { greeting: string; title?: string }) {
  return (
    <header data-testid="header">
      {greeting} {title}
    </header>
  )
}
