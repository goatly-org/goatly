# Favicons

Everything a website needs for its browser tab and home-screen icons. Copy the files in this folder
(not the `png/` subfolder) to the root of the site, e.g. a Gatsby site's `static/` folder.

| File                                           | Size               | What it is                                                                          |
| ---------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------- |
| [`favicon.svg`](favicon.svg)                   | scalable           | Colour head crop; switches between light and dark colours with the browser theme    |
| [`favicon.ico`](favicon.ico)                   | 16, 32, 48 px      | Outlined head crop, for browsers without SVG favicons; works on light and dark tabs |
| [`apple-touch-icon.png`](apple-touch-icon.png) | 180 px             | Icon on the tile, for iOS "Add to Home Screen" (needs a solid background)           |
| [`icon-192.png`](icon-192.png)                 | 192 px             | Icon on the tile, Android / PWA                                                     |
| [`icon-512.png`](icon-512.png)                 | 512 px             | Icon on the tile, Android / PWA splash screen                                       |
| [`site.webmanifest`](site.webmanifest)         | –                  | Web app manifest that points to the two PNG icons                                   |
| [`png/`](png/)                                 | 16, 32, 48, 256 px | The outlined head crop as single PNGs, for tools that want PNG files                |

## HTML

```html
<link rel="icon" href="/favicon.ico" sizes="48x48" />
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<link rel="manifest" href="/site.webmanifest" />
```

Browsers that support SVG favicons pick `favicon.svg`; the others fall back to `favicon.ico`.

In a Gatsby site the tags can go into the `Head` export of a page or a shared SEO component:

```jsx
export const Head = () => (
  <>
    <link rel="icon" href="/favicon.ico" sizes="48x48" />
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <link rel="manifest" href="/site.webmanifest" />
  </>
)
```
