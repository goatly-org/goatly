---
"@goatly/image": patch
---

Publish `@goatly/image` to npm: gatsby-plugin-image, gatsby-plugin-sharp and gatsby-transformer-sharp for goatly, with images processed by libvips through a Rust addon instead of sharp. It is experimental. On Linux (glibc and musl, x64 and arm64) and macOS (Apple silicon and Intel) it installs ready to use: the addon is prebuilt, and libvips comes from sharp's prebuilt `@img/sharp-libvips-*` packages (an optional dependency). Elsewhere, build the addon from source against the system's libvips (see its README).
