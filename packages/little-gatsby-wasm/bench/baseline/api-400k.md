| 400,001 pages                                      | API (full sync) |
| -------------------------------------------------- | --------------: |
| **Cold build** (no `.cache`, `public`)             |         166.8 s |
| **Warm build**, nothing changed                    |          45.8 s |
| **Warm build**, one post edited                    |          52.1 s |
| **Warm build**, post template edited (code change) |         138.2 s |

Peak memory of the whole process tree, in MB (PSS / anon):

|                                                | API (full sync) |
| ---------------------------------------------- | --------------: |
| Cold build (no `.cache`, `public`)             |   3,039 / 3,001 |
| Warm build, nothing changed                    |   2,687 / 2,662 |
| Warm build, one post edited                    |   2,921 / 2,886 |
| Warm build, post template edited (code change) |   2,583 / 2,547 |

Sourcing (source and transform nodes) and page queries that ran:

|                                                | API (full sync) |
| ---------------------------------------------- | --------------: |
| Cold build (no `.cache`, `public`)             | 13.1 s, 400,001 |
| Warm build, nothing changed                    |        9.4 s, 0 |
| Warm build, one post edited                    |   9.1 s, 19,068 |
| Warm build, post template edited (code change) |        9.2 s, 0 |

Output of the cold build (`public`):

|                         | API (full sync) |
| ----------------------- | --------------: |
| HTML, all pages         |        1,411 MB |
| page-data, all pages    |          965 MB |
| HTML per post page      |            3 KB |
| page-data per post page |            2 KB |

Where the time goes (cold build):

| Phase                         | API (full sync) |
| ----------------------------- | --------------: |
| Source & transform nodes      |          13.1 s |
| Schema                        |           0.0 s |
| createPages                   |          15.6 s |
| JS + HTML renderer bundles    |           4.3 s |
| Page queries + HTML (workers) |         134.0 s |
