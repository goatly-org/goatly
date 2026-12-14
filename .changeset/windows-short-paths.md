---
"goatly": patch
---

Fix `goatly develop` answering 403 for the site's images when the site's path has Windows 8.3 short names (such as `C:\Users\RUNNER~1` in `%TEMP%`), and a build that could fail on Windows with "The bundler's process (Vite + Rolldown) exited with code 0 before the bundles were built".
