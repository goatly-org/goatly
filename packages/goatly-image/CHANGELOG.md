# @goatly/image

## 0.6.0

### Patch Changes

- [#302](https://github.com/goatly-org/goatly/pull/302) [`a484a06`](https://github.com/goatly-org/goatly/commit/a484a066aa1f4b287aa4ca58b9bb610b3e0cc8a9) Thanks [@Pyrax](https://github.com/Pyrax)! - Update dependencies: Vite 8.4.5, magic-string 1.5.3, js-yaml 5.6.1, devframe 1.6.0 and other patch releases.

- [#319](https://github.com/goatly-org/goatly/pull/319) [`9506864`](https://github.com/goatly-org/goatly/commit/9506864efbcbf693c45540482057518162ae94fb) Thanks [@Pyrax](https://github.com/Pyrax)! - Update dependencies, among them Vite 8.4.6, graphql 16.16 and MDX 3.2.

- [#283](https://github.com/goatly-org/goatly/pull/283) [`adbf886`](https://github.com/goatly-org/goatly/commit/adbf88689547746fa6623a8167f8ffc4e96d5b97) Thanks [@Pyrax](https://github.com/Pyrax)! - Update dependencies: Vite 8.4.4, magic-string 1.5.1, devframe 1.5.0 and smaller patch releases.

- [#307](https://github.com/goatly-org/goatly/pull/307) [`5dc2a5c`](https://github.com/goatly-org/goatly/commit/5dc2a5c245fded9cba5de938321d6b57b509079d) Thanks [@Pyrax](https://github.com/Pyrax)! - Match URL paths, layout names and the opening line of frontmatter in linear time, so that a very long run of slashes or spaces no longer slows them down.

## 0.5.0

### Patch Changes

- [#249](https://github.com/goatly-org/goatly/pull/249) [`d0ad60c`](https://github.com/goatly-org/goatly/commit/d0ad60c73f7831bdef4ab81c49e91b55414b5d46) Thanks [@Pyrax](https://github.com/Pyrax)! - `scripts/build-native.mjs --arch x64|arm64` cross-compiles the addon for the other architecture on macOS and Windows.

## 0.4.0

### Patch Changes

- [#233](https://github.com/goatly-org/goatly/pull/233) [`f3eb1f2`](https://github.com/goatly-org/goatly/commit/f3eb1f29503eb07416da8639ab996e5b274c92f2) Thanks [@Pyrax](https://github.com/Pyrax)! - Process images faster: the outputs of a `gatsbyImageData` call, in all of its formats, are one job (the source decoded once for them), more of them run at a time, and AVIF is encoded on several threads again with libvips 8.16 and later, as in the prebuilt addons. `GOATLY_IMAGE_THREADS` now defaults to four per CPU.

- [#233](https://github.com/goatly-org/goatly/pull/233) [`f3eb1f2`](https://github.com/goatly-org/goatly/commit/f3eb1f29503eb07416da8639ab996e5b274c92f2) Thanks [@Pyrax](https://github.com/Pyrax)! - Publish `@goatly/image` to npm: gatsby-plugin-image, gatsby-plugin-sharp and gatsby-transformer-sharp for goatly, with images processed by libvips through a Rust addon instead of sharp. On Linux (glibc 2.28 or later and musl 1.2.5 or later, x64 and arm64) macOS (11 or later on Apple silicon, 10.15 or later on Intel) and Windows (x64 and arm64) it installs ready to use: the addon is prebuilt, and libvips comes from sharp's prebuilt `@img/sharp-libvips-*` packages (on Windows, `@img/sharp-win32-*`), an optional dependency. Elsewhere, build the addon from source against the system's libvips (see its README).

- [#233](https://github.com/goatly-org/goatly/pull/233) [`f3eb1f2`](https://github.com/goatly-org/goatly/commit/f3eb1f29503eb07416da8639ab996e5b274c92f2) Thanks [@Pyrax](https://github.com/Pyrax)! - Plugins can replace other packages for the plugins that require them: a plugin lists them in its package.json (`"goatly": { "replaces": { … } }`), and while it is in gatsby-config, a `require` of a replaced package in Node loads the plugin's module instead, and the replaced package counts as configured for plugins that check for it. `@goatly/image` uses it for gatsby-plugin-sharp, gatsby-plugin-sharp/plugin-options, gatsby-plugin-image and gatsby-plugin-image/graphql-utils, so gatsby-remark-images and gatsby-source-contentful work with it unchanged. `@goatly/image/sharp` adds `stats` (gatsby-remark-images' `disableBgImageOnAlpha`), and `@goatly/image/sharp/plugin-options` is new.
