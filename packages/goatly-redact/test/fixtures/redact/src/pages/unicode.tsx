import type { HeadFC } from "gatsby"

/** Lots of multi-byte text (streamed by the server renderer in chunks) */
export default function Unicode() {
  return (
    <main>
      <h1>Unicode</h1>
      {Array.from({ length: 3000 }, (_, i) => (
        <span key={i}>✓✓✓ {i} 日本語</span>
      ))}
    </main>
  )
}

export const Head: HeadFC = () => <title>Unicode ✓ 日本語</title>
