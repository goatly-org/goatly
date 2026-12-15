---
"goatly": patch
---

Build faster with React Compiler: the browser and the server bundle compile each of the site's files once instead of once each. On two sites with 2,000 components, bundling took a quarter to a third less time (31.9 s to 24.2 s, and 12.4 s to 8.0 s), for 1% more peak memory of the bundler's process. Builds that write source maps, and `outputMode: "ssr"`, compile as before.
