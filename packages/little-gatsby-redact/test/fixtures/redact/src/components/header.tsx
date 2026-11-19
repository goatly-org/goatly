export default function Header({ greeting }: { greeting: string }) {
  return <header data-testid="header">{greeting}</header>
}
