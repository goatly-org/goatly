---
"goatly": patch
---

Build: measure the free memory once for everything that asks. The heap growth, the adaptive query workers and the worker plans now share one memory sampler, so macOS runs one `vm_stat` a second instead of one per sampler and one more for every plan, and Linux reads the cgroup limits once a second instead of four times.
