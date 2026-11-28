import { createElement, forwardRef, type ReactNode } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// (defined by Vite in real builds)
vi.stubGlobal("__BASE_PATH__", "")
vi.stubGlobal("__PATH_PREFIX__", "")
vi.stubGlobal("__TRAILING_SLASH__", "always")

const { HOVER_DELAY_MS, Link, LinkProvider, useLink, useLinkConfig } =
  await import("../src/runtime/link")
const { LocationContext } = await import("../src/runtime/router")
type GatsbyLinkProps = import("../src/runtime/link").GatsbyLinkProps

const location = (pathname: string) => ({
  pathname,
  search: "",
  hash: "",
  href: pathname,
  origin: "",
  protocol: "",
  host: "",
  hostname: "",
  port: "",
  state: null,
  key: pathname,
})

function render(element: ReactNode, pathname = "/blog/") {
  return renderToString(
    createElement(
      LocationContext.Provider,
      { value: { location: location(pathname), navigate: async () => {} } },
      element,
    ),
  )
}

const click = (overrides: Record<string, unknown> = {}) => ({
  button: 0,
  defaultPrevented: false,
  metaKey: false,
  altKey: false,
  ctrlKey: false,
  shiftKey: false,
  preventDefault: vi.fn(),
  ...overrides,
})

/** an `as` component that records the props it got */
function capture() {
  const calls: any[] = []
  const Component = forwardRef<HTMLAnchorElement, any>(function Capture(props, _ref) {
    calls.push(props)
    return createElement("a", { href: props.href, className: props.className }, props.children)
  })
  return { Component, calls }
}

let win: { ___navigate: ReturnType<typeof vi.fn>; ___loader: { hovering: any; enqueue: any } }
beforeEach(() => {
  win = { ___navigate: vi.fn(), ___loader: { hovering: vi.fn(), enqueue: vi.fn() } }
  vi.stubGlobal("window", win)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.stubGlobal("__BASE_PATH__", "")
  vi.stubGlobal("__PATH_PREFIX__", "")
  vi.stubGlobal("__TRAILING_SLASH__", "always")
})

describe("Link", () => {
  it("renders an <a> with the rewritten href and active props (as before)", () => {
    const html = render(createElement(Link, { to: "/blog", activeClassName: "on" }, "Blog"))
    expect(html).toBe('<a aria-current="page" class="on" href="/blog/">Blog</a>')
    expect(render(createElement(Link, { to: "/about", activeClassName: "on" }, "About"))).toBe(
      '<a href="/about/">About</a>',
    )
  })

  it("renders `as` with the link's props and navigates on click", () => {
    const { Component, calls } = capture()
    render(createElement(Link, { to: "/about", as: Component, state: { a: 1 }, title: "y" }))
    const props = calls[0]
    expect(props).toMatchObject({ href: "/about/", title: "y" })
    expect(props.to).toBeUndefined()
    const e = click()
    props.onClick(e)
    expect(e.preventDefault).toHaveBeenCalled()
    expect(win.___navigate).toHaveBeenCalledWith("/about/", { state: { a: 1 }, replace: undefined })
    props.onFocus({})
    expect(win.___loader.hovering).toHaveBeenCalledWith("/about/")
  })

  it("loads the page after the pointer stayed on the link for HOVER_DELAY_MS", () => {
    vi.useFakeTimers()
    try {
      const { Component, calls } = capture()
      render(createElement(Link, { to: "/about", as: Component }))
      calls[0].onMouseEnter({})
      calls[0].onMouseLeave({})
      vi.advanceTimersByTime(HOVER_DELAY_MS)
      expect(win.___loader.hovering).not.toHaveBeenCalled()
      calls[0].onMouseEnter({})
      vi.advanceTimersByTime(HOVER_DELAY_MS)
      expect(win.___loader.hovering).toHaveBeenCalledWith("/about/")
    } finally {
      vi.useRealTimers()
    }
  })

  it("leaves modified clicks and links with a target to the browser", () => {
    const { Component, calls } = capture()
    render(createElement(Link, { to: "/about", as: Component }))
    render(createElement(Link, { to: "/about", as: Component, target: "_blank" }))
    calls[0].onClick(click({ metaKey: true }))
    calls[1].onClick(click())
    expect(win.___navigate).not.toHaveBeenCalled()
  })

  it("prefetch={false} does not load the page on hover", () => {
    const { Component, calls } = capture()
    render(createElement(Link, { to: "/about", as: Component, prefetch: false }))
    calls[0].onFocus({})
    calls[0].onPointerDown({})
    expect(win.___loader.hovering).not.toHaveBeenCalled()
  })

  it("passes onClick through on external links", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { Component, calls } = capture()
    const onClick = vi.fn()
    render(createElement(Link, { to: "https://example.com", as: Component, onClick }))
    const e = click()
    calls[0].onClick(e)
    expect(onClick).toHaveBeenCalled()
    expect(e.preventDefault).not.toHaveBeenCalled()
    expect(calls[0].href).toBe("https://example.com")
    warn.mockRestore()
  })
})

describe("LinkProvider", () => {
  it("sets defaults that the links' own props override", () => {
    const html = render(
      createElement(
        LinkProvider,
        { activeClassName: "active", partiallyActive: true },
        createElement(Link, { to: "/" }, "Home"),
        createElement(Link, { to: "/", partiallyActive: false }, "Exact"),
        createElement(Link, { to: "/blog", activeClassName: "mine" }, "Blog"),
      ),
    )
    expect(html).toBe(
      '<a class="active" href="/">Home</a><a href="/">Exact</a>' +
        '<a aria-current="page" class="mine" href="/blog/">Blog</a>',
    )
  })

  it("replaces every Link with `component`, which can render the built-in Link", () => {
    const seen: any[] = []
    const MyLink = forwardRef<HTMLAnchorElement, GatsbyLinkProps>(function MyLink(props, ref) {
      seen.push(props)
      return createElement(Link, { ...props, ref, className: "fancy" })
    })
    const html = render(
      createElement(LinkProvider, { component: MyLink }, createElement(Link, { to: "/x" }, "X")),
    )
    expect(html).toBe('<a class="fancy" href="/x/">X</a>')
    expect(seen).toHaveLength(1)
    expect(seen[0].to).toBe("/x")
  })

  it("merges nested providers", () => {
    let config: any
    function Probe() {
      config = useLinkConfig()
      return null
    }
    render(
      createElement(
        LinkProvider,
        { prefetch: "intent", activeClassName: "a" },
        createElement(LinkProvider, { activeClassName: "b" }, createElement(Probe)),
      ),
    )
    expect(config).toEqual({ prefetch: "intent", activeClassName: "b" })
  })
})

describe("useLink", () => {
  it("returns the link state and props for custom elements", () => {
    let result: any
    function NavItem({ to }: { to: string }) {
      result = useLink({ to: `../${to}`, partiallyActive: true })
      return createElement("button", { onClick: result.linkProps.onClick }, to)
    }
    render(createElement(NavItem, { to: "about" }), "/blog/post/")
    expect(result).toMatchObject({
      href: "/blog/about/",
      isCurrent: false,
      isPartiallyCurrent: false,
      isActive: false,
      isExternal: false,
    })
    render(createElement(NavItem, { to: "post" }), "/blog/post/")
    expect(result).toMatchObject({ href: "/blog/post/", isCurrent: true, isActive: true })
    expect(result.linkProps["aria-current"]).toBe("page")
    // a click on the current page replaces the history entry
    result.linkProps.onClick(click())
    expect(win.___navigate).toHaveBeenCalledWith("/blog/post/", {
      state: undefined,
      replace: true,
    })
  })

  it("uses the provider's prefetch default", () => {
    let result: any
    function Probe() {
      result = useLink({ to: "/a" })
      return null
    }
    render(createElement(LinkProvider, { prefetch: false }, createElement(Probe)))
    result.linkProps.onFocus({})
    expect(win.___loader.hovering).not.toHaveBeenCalled()
  })

  it("defaults to gatsby-config's prefetch, which a LinkProvider overrides", () => {
    vi.stubGlobal("__PREFETCH__", false)
    let result: any
    function Probe() {
      result = useLink({ to: "/a" })
      return null
    }
    render(createElement(Probe))
    result.linkProps.onFocus({})
    expect(win.___loader.hovering).not.toHaveBeenCalled()
    render(createElement(LinkProvider, { prefetch: "intent" }, createElement(Probe)))
    result.linkProps.onFocus({})
    expect(win.___loader.hovering).toHaveBeenCalledWith("/a/")
  })
})
