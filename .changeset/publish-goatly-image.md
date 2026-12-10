---
"@goatly/image": patch
---

Publish `@goatly/image` to npm: gatsby-plugin-image, gatsby-plugin-sharp and gatsby-transformer-sharp for goatly, with images processed by libvips through a Rust addon instead of sharp. It is experimental. The addon comes prebuilt for Linux (glibc, x64 and arm64) and macOS (arm64) and uses the system's libvips (8.15 or later); elsewhere, build it from source (see its README).
