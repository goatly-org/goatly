import { useSyncExternalStore } from "react"
import { Link, Script } from "gatsby"

/** served by a local server in the e2e tests (allowed in `partytownProxiedURLs`) */
const thirdParty = "http://127.0.0.1:47123"

const noSubscription = () => () => {}

/** an off-main-thread script that is only rendered on the client, right after hydration */
function ClientOnlyScript() {
  const isClient = useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  )
  if (!isClient) return null
  return (
    <Script id="pt-client" strategy="off-main-thread">
      {`document.getElementById("pt-client-target").textContent = "client script ran";`}
    </Script>
  )
}

export default function PartytownPage() {
  return (
    <main>
      <h1>Partytown</h1>
      <p id="pt-inline-target">pending</p>
      <p id="pt-third-party-target">pending</p>
      <p id="pt-client-target">pending</p>
      <Script id="pt-inline" strategy="off-main-thread" forward={["ptEvents.push"]}>
        {`document.getElementById("pt-inline-target").textContent = "inline script ran";`}
      </Script>
      <Script id="pt-third-party" strategy="off-main-thread" src={`${thirdParty}/third-party.js`} />
      <ClientOnlyScript />
      <Link to="/about" id="to-about">
        About
      </Link>
    </main>
  )
}

export const Head = () => <title>Partytown</title>
