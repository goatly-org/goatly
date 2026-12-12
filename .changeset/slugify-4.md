---
"goatly": minor
---

**Breaking:** collection routes (`src/pages/{Post.title}.tsx`) now slugify their values with `@sindresorhus/slugify` 4.x instead of 1.x (Gatsby's). Some pages get new URLs: contractions (`dont-panic`, not `don-t-panic`), acronyms with a plural "s" (`rest-apis`, not `rest-ap-is`), some Cyrillic letters, and currency signs such as `€` (`e100-deals`, not `100-deals`). Links from `gatsbyPath` follow. The build warns about each page whose URL changed, with its old and new URL, unless the old URL has a page or a redirect, and lists the pages whose values have letters or signs that may have changed their URL. See "Collection route URLs" in the README.
