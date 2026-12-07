import { useEffect, useRef, useState, type CSSProperties } from "react"

export interface TerminalSession {
  /** the label of its tab */
  name: string
  /** what stands before a line, e.g. "$" */
  prompt: string
  lines: string[]
  /** the lines are one message: only the first one gets the prompt */
  message?: boolean
}

/**
 * A terminal window that types its lines when it scrolls into view (styles/sections.css), with a
 * tab per session and a button that copies the lines of the selected one.
 */
export function Terminal({
  sessions,
  className = "",
}: {
  sessions: TerminalSession[]
  className?: string
}) {
  const [selected, setSelected] = useState(0)
  // (typed again after a switch, also when the terminal had no entrance)
  const [switched, setSwitched] = useState(false)
  const [copied, setCopied] = useState(false)
  const timer = useRef(0)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const { prompt, lines, message } = sessions[selected]
  const select = (index: number) => {
    if (index === selected) return
    setSelected(index)
    setSwitched(true)
    setCopied(false)
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(lines.join("\n"))
    } catch {
      return
    }
    setCopied(true)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), 1600)
  }

  // each line starts once the ones before it are typed: the number of characters before it
  const before = lines.map((_, i) => lines.slice(0, i).reduce((sum, line) => sum + line.length, 0))
  return (
    <div data-reveal="" className={`terminal ${switched ? "terminal-switched" : ""} ${className}`}>
      <div className="flex items-center gap-1.5 px-4 pt-3.5">
        <span className="size-2.5 rounded-full bg-edge" />
        <span className="size-2.5 rounded-full bg-edge" />
        <span className="size-2.5 rounded-full bg-hat" />
        <div role="tablist" aria-label="Who sets it up" className="ml-3 flex gap-1">
          {sessions.map((session, index) => (
            <button
              key={session.name}
              type="button"
              role="tab"
              id={`terminal-tab-${index}`}
              aria-selected={index === selected}
              aria-controls="terminal-panel"
              onClick={() => select(index)}
              className="terminal-tab"
            >
              {session.name}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={copy}
          className="ml-auto rounded-md px-2 py-0.5 font-sans text-xs text-horn hover:text-cream focus-visible:outline-2 focus-visible:outline-hat"
        >
          <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre
        role="tabpanel"
        id="terminal-panel"
        aria-labelledby={`terminal-tab-${selected}`}
        className="overflow-x-auto px-5 pt-3 pb-5 text-left text-[0.8rem] sm:text-[0.95rem]"
      >
        {/* (a new element per session: its lines are typed from the start) */}
        <code key={selected}>
          {lines.map((line, i) => (
            <span key={line} className="block whitespace-pre">
              <span className="text-horn select-none">
                {message && i > 0 ? " ".repeat(prompt.length) : prompt}{" "}
              </span>
              <span
                className={`terminal-typed ${i === lines.length - 1 ? "terminal-last" : ""}`}
                style={{ "--chars": line.length, "--before": before[i] } as CSSProperties}
              >
                {line}
              </span>
            </span>
          ))}
        </code>
      </pre>
    </div>
  )
}
