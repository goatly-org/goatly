---
"goatly": patch
---

Build on macOS: the heap growth and the adaptive query workers share one background `vm_stat` (once a second), and the plans of the workers take its reading instead of each running `vm_stat` synchronously (about 10 ms).
