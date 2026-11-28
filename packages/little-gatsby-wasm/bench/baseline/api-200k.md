| 200,001 pages                                      | API (full sync) |
| -------------------------------------------------- | --------------: |
| **Cold build** (no `.cache`, `public`)             |          79.7 s |
| **Warm build**, nothing changed                    |          18.5 s |
| **Warm build**, one post edited                    |          23.7 s |
| **Warm build**, post template edited (code change) |          59.0 s |

Peak memory of the whole process tree, in MB (PSS / anon):

|                                                | API (full sync) |
| ---------------------------------------------- | --------------: |
| Cold build (no `.cache`, `public`)             |   2,182 / 2,145 |
| Warm build, nothing changed                    |   1,358 / 1,324 |
| Warm build, one post edited                    |   1,693 / 1,656 |
| Warm build, post template edited (code change) |   1,629 / 1,593 |

Sourcing (source and transform nodes) and page queries that ran:

|                                                | API (full sync) |
| ---------------------------------------------- | --------------: |
| Cold build (no `.cache`, `public`)             |  5.7 s, 200,001 |
| Warm build, nothing changed                    |        4.6 s, 0 |
| Warm build, one post edited                    |    4.6 s, 9,544 |
| Warm build, post template edited (code change) |        4.8 s, 0 |

Output of the cold build (`public`):

|                         | API (full sync) |
| ----------------------- | --------------: |
| HTML, all pages         |          705 MB |
| page-data, all pages    |          482 MB |
| HTML per post page      |            3 KB |
| page-data per post page |            2 KB |

Where the time goes (cold build):

| Phase                         | API (full sync) |
| ----------------------------- | --------------: |
| Source & transform nodes      |           5.7 s |
| Schema                        |           0.0 s |
| createPages                   |           6.0 s |
| JS + HTML renderer bundles    |           1.9 s |
| Page queries + HTML (workers) |          66.2 s |
