// imported lazily by the page-css page: its CSS is in the module graph only once it has rendered
import "../styles/lazy-styled.css"

export default function LazyStyled() {
  return <p className="lazy-styled">Lazy and styled</p>
}
