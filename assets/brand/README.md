# goatly brand assets

The logo of goatly (the new name of little-gatsby): a goat in a yellow builder's hard hat.

```
assets/brand/
├── logo/      app icon on its tile, wordmarks (icon + "goatly")
├── mark/      the goat without a background
├── head/      head + hat crop, for small sizes
├── motion/    animated icon (CSS-animated SVG): hat drop, hop in, nod, idle …
└── favicon/   favicon.svg, favicon.ico, touch and manifest icons
```

Every folder has its own README with the details.

## Which file do I need?

| I need …                                                    | Use                                                                                      |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| The logo in a README, on the website header or in docs      | [`logo/goatly-wordmark-light.svg`](logo/goatly-wordmark-light.svg) on light backgrounds  |
| The same on a dark background or in dark mode               | [`logo/goatly-wordmark-dark.svg`](logo/goatly-wordmark-dark.svg)                         |
| A square icon: avatar, GitHub org, npm, social image, app   | [`logo/goatly-icon.svg`](logo/goatly-icon.svg)                                           |
| The goat on top of a photo, a coloured area or merchandise  | [`mark/goatly-mark-outline.svg`](mark/goatly-mark-outline.svg) (works on any background) |
| Print or engraving in a single ink, on a dark material      | [`mark/goatly-mark-white.svg`](mark/goatly-mark-white.svg)                               |
| A tiny icon (24 px or less) inside a UI                     | a file from [`head/`](head/)                                                             |
| The browser tab icon of a website                           | [`favicon/`](favicon/), see its README for the HTML                                      |
| An animated logo for a website (load, hover, loading, idle) | a file from [`motion/`](motion/), see its README for which one when                      |

Rules of thumb:

- **Prefer the tile.** `goatly-icon.svg` and the wordmarks carry their own charcoal background, so
  they look the same everywhere. Reach for `mark/` and `head/` only when the tile does not fit.
- **Below 32 px, use the head crop.** At favicon size the full goat becomes a blur; the head with the
  hat stays recognisable.
- **Unsure about the background?** Use an `outline` file: the charcoal outline gives the white goat
  an edge on light backgrounds and blends in on dark ones.

## Colours

| Name      | Hex       | OKLCH                      | Used for                      |
| --------- | --------- | -------------------------- | ----------------------------- |
| Charcoal  | `#1E2227` | `oklch(25.0% 0.011 254.0)` | tile, outlines, text on light |
| Cream     | `#F3EDE2` | `oklch(94.8% 0.016 82.8)`  | goat, text on dark            |
| Hard-hat  | `#FFB800` | `oklch(82.7% 0.171 80.5)`  | hat                           |
| Hat shade | `#E59E00` | `oklch(75.0% 0.157 76.6)`  | hat ridge and brim edge       |
| Horn      | `#C9B79C` | `oklch(78.8% 0.042 78.0)`  | horn                          |
| Ear       | `#E2D6C3` | `oklch(88.1% 0.029 79.5)`  | ear                           |
| Shadow    | `#2E333A` | `oklch(31.9% 0.014 256.8)` | ground shadow on the tile     |

The wordmark is set in **Archivo ExtraBold** (Google Fonts, SIL Open Font License) with −4 %
letter spacing. In the SVG files the text is converted to outlines, so the font does not need to be
installed.

## Please don't

- recolour the goat or the hat outside the colours above
- stretch, rotate or add effects (shadows, gradients, glows) to the logo
- put the white mark on a light background without the outline
- separate the hat from the goat, except in the animations in [`motion/`](motion/)
- crowd it: keep a clear space around the logo of at least the height of the hat
