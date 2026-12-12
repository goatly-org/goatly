---
"@goatly/image": patch
---

Process images faster: the outputs of a `gatsbyImageData` call, in all of its formats, are one job (the source decoded once for them), more of them run at a time, and AVIF is encoded on several threads again with libvips 8.16 and later, as in the prebuilt addons. `GOATLY_IMAGE_THREADS` now defaults to four per CPU.
