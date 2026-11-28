# Motion

Animated versions of the app icon. Each file is a self-contained SVG with CSS animations: no
JavaScript, no player library, a few kB each.

| File                                                 | Trigger   | Duration    | What happens                                                                  |
| ---------------------------------------------------- | --------- | ----------- | ----------------------------------------------------------------------------- |
| [`goatly-hat-drop.svg`](goatly-hat-drop.svg)         | page load | 2.7 s, once | The hat is thrown in, lands on the head; the goat tilts its head to settle it |
| [`goatly-hop-in.svg`](goatly-hop-in.svg)             | page load | 2.2 s, once | The goat hops in from the left in two bounces                                 |
| [`goatly-build-done.svg`](goatly-build-done.svg)     | success   | 1.6 s, once | The goat jumps and flips its hat in a full spin                               |
| [`goatly-nod.svg`](goatly-nod.svg)                   | hover     | 1.2 s       | Two quick nods                                                                |
| [`goatly-hat-tip.svg`](goatly-hat-tip.svg)           | hover     | 2 s         | The goat lifts its hat and winks                                              |
| [`goatly-trot.svg`](goatly-trot.svg)                 | loading   | 0.7 s loop  | Trotting on the spot                                                          |
| [`goatly-idle.svg`](goatly-idle.svg)                 | always    | loops       | All five idle loops below together, each at a slightly different speed        |
| [`goatly-idle-breathe.svg`](goatly-idle-breathe.svg) | always    | 4.5 s loop  | The body swells by about 4 % and settles                                      |
| [`goatly-idle-blink.svg`](goatly-idle-blink.svg)     | always    | every 5 s   | A quick blink                                                                 |
| [`goatly-idle-ear.svg`](goatly-idle-ear.svg)         | always    | every 7 s   | The ear twitches back and springs forward                                     |
| [`goatly-idle-tail.svg`](goatly-idle-tail.svg)       | always    | every 6 s   | Two quick flicks of the tail                                                  |
| [`goatly-idle-look.svg`](goatly-idle-look.svg)       | always    | 10 s loop   | The head slowly tilts up 4°, holds, comes back                                |

Every animation ends in the same rest pose as the static [`../logo/goatly-icon.svg`](../logo/goatly-icon.svg),
and all of them are switched off when the visitor has **reduced motion** turned on
(`prefers-reduced-motion: reduce`).

## Which one when

- **Website header logo:** `goatly-idle.svg`, or a single idle loop such as `goatly-idle-blink.svg`
  for something even calmer; `goatly-nod.svg` if it should react to the cursor.
  Don't combine an idle loop with a hover animation on the same logo.
- **Hero or splash screen, once per visit:** `goatly-hat-drop.svg` (the signature animation) or
  `goatly-hop-in.svg`.
- **Sign-up / "Get started" button:** `goatly-hat-tip.svg` next to the button.
- **Build or page loading:** `goatly-trot.svg` while waiting, then swap to `goatly-build-done.svg`
  when it succeeds.
- **Anywhere it would distract** (docs pages, long forms, small icons under 48 px): use the static
  icon instead.

## Embedding

**As an image.** Page-load and loop animations play on their own:

```html
<img src="/goatly-hat-drop.svg" width="96" height="96" alt="goatly" />
```

Hover animations need the SVG **inline** in the page, because an `<img>` never receives hover
events. Paste the SVG markup into the page (or import it as a React component), then hover it or add
the `is-playing` class from JavaScript:

```js
const logo = document.querySelector(".goatly-nod")
logo.classList.add("is-playing")
logo.addEventListener("animationend", () => logo.classList.remove("is-playing"), { once: true })
```

**Replaying a one-off animation** (hat drop, hop in, build done): it runs when the SVG appears in the
page. To play it again, put the SVG into the page again, for example by changing its React `key`.

Each file scopes its styles to its own class (`.goatly-hat-drop`, `.goatly-nod`, …) and prefixes
its keyframes with `goatly-`, so several of them can be inlined on the same page without clashing.

## Editing

The shapes, groups and pivot points are the same in every file:

- `goat` (everything except tile and shadow) pivots at the hooves
- `head` (horn, face, beard, ear, eye and hat) pivots at the neck
- `hat` pivots at the centre of the brim
- `leg1` … `leg4`, `tail`, `ear`, `eye` and `body` pivot where they attach

To change a timing, edit the `animation:` duration or the `@keyframes` percentages in the file's
`<style>` block. See [`../README.md`](../README.md) for the colours.
