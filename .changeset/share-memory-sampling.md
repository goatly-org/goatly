---
"goatly": patch
---

Build on macOS: run one `vm_stat` a second for the whole build instead of one for each part that follows the free memory, and none for each plan of the workers while that runs. On Linux a build reads its cgroup limits once a second instead of four times, and finds its cgroups once.
