import { useEffect, useRef, useState, type CSSProperties } from "react"

/** A terminal window that types its commands when it scrolls into view (global.css). */
export function Terminal({ commands, className = "" }: { commands: string[]; className?: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef(0)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(commands.join("\n"))
    } catch {
      return
    }
    setCopied(true)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), 1600)
  }

  // each command starts once the ones before it are typed: the number of characters before it
  const before = commands.map((_, i) =>
    commands.slice(0, i).reduce((sum, command) => sum + command.length, 0),
  )
  return (
    <div data-reveal="" className={`terminal ${className}`}>
      <div className="flex items-center gap-1.5 px-4 pt-3.5">
        <span className="size-2.5 rounded-full bg-edge" />
        <span className="size-2.5 rounded-full bg-edge" />
        <span className="size-2.5 rounded-full bg-hat" />
        <button
          type="button"
          onClick={copy}
          className="ml-auto rounded-md px-2 py-0.5 font-sans text-xs text-horn hover:text-cream focus-visible:outline-2 focus-visible:outline-hat"
        >
          <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="overflow-x-auto px-5 pt-2 pb-5 text-left text-[0.8rem] sm:text-[0.95rem]">
        <code>
          {commands.map((command, i) => (
            <span key={command} className="block whitespace-nowrap">
              <span className="text-horn select-none">$ </span>
              <span
                className={`terminal-typed ${i === commands.length - 1 ? "terminal-last" : ""}`}
                style={{ "--chars": command.length, "--before": before[i] } as CSSProperties}
              >
                {command}
              </span>
            </span>
          ))}
        </code>
      </pre>
    </div>
  )
}
