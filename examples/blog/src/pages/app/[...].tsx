import { Router, Link, useLocation } from "@reach/router"
import type { PageProps } from "gatsby"

function Profile({ id }: { id?: string; path?: string }) {
  const location = useLocation()
  return (
    <div>
      <h2>Profile {id}</h2>
      <p data-testid="profile-location">{location.pathname}</p>
      <Link to="/app/settings/">Settings</Link>
    </div>
  )
}

function Settings(_: { path?: string }) {
  return <h2>Settings</h2>
}

function Home(_: { path?: string; default?: boolean }) {
  return <h2>App home</h2>
}

export default function App({ params }: PageProps) {
  return (
    <section>
      <h1>Client-only app</h1>
      <p data-testid="splat">splat: {params["*"]}</p>
      <Router basepath="/app">
        <Profile path="/profile/:id" />
        <Settings path="/settings" />
        <Home default />
      </Router>
    </section>
  )
}
