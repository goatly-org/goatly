# Logo

The primary logo: the goat with its hard hat on a charcoal tile with rounded corners.

| File                                                     | Preview                                                  | Use for                                                                   |
| -------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------- |
| [`goatly-icon.svg`](goatly-icon.svg)                     | <img src="goatly-icon.svg" width="64" alt="">            | Avatars (GitHub, npm, Discord), app icons, social cards, anywhere square  |
| [`goatly-wordmark-light.svg`](goatly-wordmark-light.svg) | <img src="goatly-wordmark-light.svg" height="40" alt=""> | README header, website header, docs, slides, all on **light** backgrounds |
| [`goatly-wordmark-dark.svg`](goatly-wordmark-dark.svg)   | <img src="goatly-wordmark-dark.svg" height="40" alt="">  | The same on **dark** backgrounds and in dark mode                         |

## Notes

- The tile is part of the logo, so `goatly-icon.svg` works on every background colour.
- Minimum size: icon 32 px; wordmark 24 px high. Below that, switch to the head crop in
  [`../head/`](../head/).
- The two wordmarks differ only in the colour of the text: charcoal `#1E2227` /
  `oklch(25.0% 0.011 254.0)` (light) or cream `#F3EDE2` / `oklch(94.8% 0.016 82.8)` (dark).
- To show the right wordmark in a GitHub README for light and dark mode:

  ```html
  <picture>
    <source
      media="(prefers-color-scheme: dark)"
      srcset="assets/brand/logo/goatly-wordmark-dark.svg"
    />
    <img src="assets/brand/logo/goatly-wordmark-light.svg" alt="goatly" height="64" />
  </picture>
  ```
