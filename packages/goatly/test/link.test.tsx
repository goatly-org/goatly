import { forwardRef, type ReactNode } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// (defined by Vite in real builds)
vi.stubGlobal("__BASE_PATH__", "")
vi.stubGlobal("__PATH_PREFIX__", "")
vi.stubGlobal("__TRAILING_SLASH__", "always")

const { HOVER_DELAY_MS, Link, LinkProvider, navigate, useLink, useLinkConfig } =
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
    <LocationContext.Provider value={{ location: location(pathname), navigate: async () => {} }}>
      {element}
    </LocationContext.Provider>,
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
    return (
      <a href={props.href} className={props.className}>
        {props.children}
      </a>
    )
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
    const html = render(
      <Link to="/blog" activeClassName="on">
        Blog
      </Link>,
    )
    expect(html).toBe('<a aria-current="page" class="on" href="/blog/">Blog</a>')
    expect(
      render(
        <Link to="/about" activeClassName="on">
          About
        </Link>,
      ),
    ).toBe('<a href="/about/">About</a>')
  })

  it("keeps the path of a file as it is, like Gatsby (no slash after .html)", () => {
    const href = (to: string, pathname?: string) =>
      /href="([^"]*)"/.exec(render(<Link to={to}>x</Link>, pathname))![1]
    const files = ["/docs/intro.html", "/sitemap.xml", "/data/site.json", "/files/guide.pdf"]
    for (const option of ["always", "never", "ignore"]) {
      vi.stubGlobal("__TRAILING_SLASH__", option)
      for (const to of files) expect([option, href(to)]).toEqual([option, to])
      expect(href("/docs/intro.html?a=1#top")).toBe("/docs/intro.html?a=1#top")
      // (relative to the current page)
      expect(href("intro.html", "/docs/")).toBe("/docs/intro.html")
    }
    vi.stubGlobal("__TRAILING_SLASH__", "always")
    // the link of the current page is the page's path: it is active
    expect(render(<Link to="/docs/intro.html">x</Link>, "/docs/intro.html")).toBe(
      '<a aria-current="page" href="/docs/intro.html">x</a>',
    )
    // only files: a dot elsewhere is part of a page's name
    expect(href("/docs/v1.2")).toBe("/docs/v1.2/")
    expect(href("/docs/intro.html/edit")).toBe("/docs/intro.html/edit/")
    // navigate() rewrites paths the same way
    vi.stubGlobal("window", { ...win, location: { pathname: "/" } })
    navigate("/docs/intro.html")
    navigate("/docs/intro")
    expect(win.___navigate.mock.calls).toEqual([
      ["/docs/intro.html", undefined],
      ["/docs/intro/", undefined],
    ])
  })

  it("renders `as` with the link's props and navigates on click", () => {
    const { Component, calls } = capture()
    render(<Link to="/about" as={Component} state={{ a: 1 }} title="y" />)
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
      render(<Link to="/about" as={Component} />)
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
    render(<Link to="/about" as={Component} />)
    render(<Link to="/about" as={Component} target="_blank" />)
    calls[0].onClick(click({ metaKey: true }))
    calls[1].onClick(click())
    expect(win.___navigate).not.toHaveBeenCalled()
  })

  it("prefetch={false} does not load the page on hover", () => {
    const { Component, calls } = capture()
    render(<Link to="/about" as={Component} prefetch={false} />)
    calls[0].onFocus({})
    calls[0].onPointerDown({})
    expect(win.___loader.hovering).not.toHaveBeenCalled()
  })

  it("passes viewTransition to navigate, not to the element", () => {
    const { Component, calls } = capture()
    const html = render(<Link to="/about" viewTransition={{ types: ["slide"] }} />)
    expect(html).toBe('<a href="/about/"></a>')
    render(<Link to="/about" as={Component} viewTransition={false} />)
    expect(calls[0]).not.toHaveProperty("viewTransition")
    calls[0].onClick(click())
    expect(win.___navigate).toHaveBeenCalledWith("/about/", {
      state: undefined,
      replace: undefined,
      viewTransition: false,
    })
  })

  it("passes onClick through on external links", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { Component, calls } = capture()
    const onClick = vi.fn()
    render(<Link to="https://example.com" as={Component} onClick={onClick} />)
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
      <LinkProvider activeClassName="active" partiallyActive>
        <Link to="/">Home</Link>
        <Link to="/" partiallyActive={false}>
          Exact
        </Link>
        <Link to="/blog" activeClassName="mine">
          Blog
        </Link>
      </LinkProvider>,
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
      return <Link {...props} ref={ref} className="fancy" />
    })
    const html = render(
      <LinkProvider component={MyLink}>
        <Link to="/x">X</Link>
      </LinkProvider>,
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
      <LinkProvider prefetch="intent" activeClassName="a">
        <LinkProvider activeClassName="b">
          <Probe />
        </LinkProvider>
      </LinkProvider>,
    )
    expect(config).toEqual({ prefetch: "intent", activeClassName: "b" })
  })
})

describe("LinkProvider viewTransition", () => {
  it("is the default of the links, which their own prop overrides", () => {
    const { Component, calls } = capture()
    render(
      <LinkProvider viewTransition={{ types: ["docs"] }}>
        <Link to="/a" as={Component} />
        <Link to="/b" as={Component} viewTransition={false} />
      </LinkProvider>,
    )
    render(<Link to="/c" as={Component} />)
    for (const props of calls) props.onClick(click())
    expect(win.___navigate.mock.calls.map(([, options]) => options.viewTransition)).toEqual([
      { types: ["docs"] },
      false,
      // (gatsby-config's viewTransitions decides)
      undefined,
    ])
  })
})

describe("useLink", () => {
  it("returns the link state and props for custom elements", () => {
    let result: any
    function NavItem({ to }: { to: string }) {
      result = useLink({ to: `../${to}`, partiallyActive: true })
      return <button onClick={result.linkProps.onClick}>{to}</button>
    }
    render(<NavItem to="about" />, "/blog/post/")
    expect(result).toMatchObject({
      href: "/blog/about/",
      isCurrent: false,
      isPartiallyCurrent: false,
      isActive: false,
      isExternal: false,
    })
    render(<NavItem to="post" />, "/blog/post/")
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
    render(
      <LinkProvider prefetch={false}>
        <Probe />
      </LinkProvider>,
    )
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
    render(<Probe />)
    result.linkProps.onFocus({})
    expect(win.___loader.hovering).not.toHaveBeenCalled()
    render(
      <LinkProvider prefetch="intent">
        <Probe />
      </LinkProvider>,
    )
    result.linkProps.onFocus({})
    expect(win.___loader.hovering).toHaveBeenCalledWith("/a/")
  })
})
