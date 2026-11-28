| 100,003 pages                                      | API (full sync) |
| -------------------------------------------------- | --------------: |
| **Cold build** (no `.cache`, `public`)             |          34.5 s |
| **Warm build**, nothing changed                    |           8.9 s |
| **Warm build**, one post edited                    |          11.9 s |
| **Warm build**, post template edited (code change) |          29.4 s |

Peak memory of the whole process tree, in MB (PSS / anon):

|                                                | API (full sync) |
| ---------------------------------------------- | --------------: |
| Cold build (no `.cache`, `public`)             |   1,489 / 1,451 |
| Warm build, nothing changed                    |       826 / 788 |
| Warm build, one post edited                    |   1,499 / 1,463 |
| Warm build, post template edited (code change) |     1,022 / 985 |

Sourcing (source and transform nodes) and page queries that ran:

|                                                | API (full sync) |
| ---------------------------------------------- | --------------: |
| Cold build (no `.cache`, `public`)             |  3.1 s, 100,003 |
| Warm build, nothing changed                    |        2.3 s, 0 |
| Warm build, one post edited                    |    2.3 s, 4,782 |
| Warm build, post template edited (code change) |        2.3 s, 0 |

Output of the cold build (`public`):

|                         | API (full sync) |
| ----------------------- | --------------: |
| HTML, all pages         |          352 MB |
| page-data, all pages    |          241 MB |
| HTML per post page      |            3 KB |
| page-data per post page |            2 KB |

Where the time goes (cold build):

| Phase                         | API (full sync) |
| ----------------------------- | --------------: |
| Source & transform nodes      |           3.1 s |
| Schema                        |           0.0 s |
| createPages                   |           2.8 s |
| JS + HTML renderer bundles    |           0.9 s |
| Page queries + HTML (workers) |          27.5 s |
