# Experiments: datastore engines

Besides the logfile and [SQLite](../packages/goatly-datastore-sqlite) stores, these engines were
built or measured as node datastores, and not kept.

A store has to:

- read synchronously, because resolvers and `getNode()` are synchronous
- be shared by the query workers of one process
- run on Node.js and Bun

The stores that goatly has are compared in [Choosing a node datastore](datastores.md#comparison).

- [Outcomes](#outcomes)
- [LMDB](#lmdb)
- [The engines that were not packaged](#the-engines-that-were-not-packaged)

## Outcomes

| Engine               | Outcome                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------- |
| LMDB (lmdb-js)       | removed: not faster than logfile, needs a native module, 0.7–0.8 GB more peak PSS        |
| RocksDB (rocksdb-js) | not packaged: slower than LMDB at writes, random reads, scans and starting query workers |
| Turso Database       | not packaged: writes 16× slower than `node:sqlite`, slower random reads                  |
| libSQL               | not packaged: writes more slowly than `node:sqlite`                                      |
| LevelDB, fjall       | not packaged: writes only asynchronously, iterates asynchronously or not at all          |
| libmdbx              | not packaged: no second open in one process (lmdbx: abandoned, doesn't load in Bun)      |
| DuckDB               | not packaged: about 1 ms per point lookup                                                |

## LMDB

[lmdb-js](https://github.com/kriszyp/lmdb-js), the store Gatsby uses, was a third datastore package
(`goatly-datastore-lmdb`). It was removed, because it was not faster than the logfile store and
needs a native module.

- **Builds** ([100k posts](benchmarks.md#large-sites-100k-pages), an earlier run): 1–8% slower than
  logfile on average, within the spread between rounds (344 s cold, 35.9 s warm, 52.5 s with one
  post edited).
- **Memory:** 0.7–0.8 GB more peak PSS, most of it database pages mapped into the process. Its
  anonymous memory was within 5% of logfile's.
- **Store operations:** about as fast as logfile at writes, random reads, and scans (within noise),
  and slower to start query workers (1.5 s).
- **Disk:** 701 MB (logfile: 510 MB).

## The engines that were not packaged

Measured in an earlier run with an earlier version of the same harness and the same nodes. The store
code was older, so compare within this table:

|                                  | RocksDB ([rocksdb-js](https://github.com/HarperFast/rocksdb-js)) | SQLite store on [Turso Database](https://github.com/tursodatabase/turso) | SQLite store on [libSQL](https://github.com/tursodatabase/libsql) |
| -------------------------------- | ---------------------------------------------------------------: | -----------------------------------------------------------------------: | ----------------------------------------------------------------: |
| Write all nodes + persist        |                                                            4.1 s |                                                                    143 s |                                                             5.3 s |
| Load (warm build start)          |                                                           0.51 s |                                                                    1.1 s |                                                             1.0 s |
| 100k random `getNode`            |                                                            1.1 s |                                                                    2.4 s |                                                             2.2 s |
| Scan 100k `MarkdownRemark` nodes |                                                            1.1 s |                                                                    1.1 s |                                                             1.0 s |
| 3 query workers loaded           |                                                            1.3 s |                                                                    2.0 s |                                                             2.0 s |
| Memory added by 3 workers (RSS)  |                                                          0.46 GB |                                                                  0.84 GB |                                                            1.4 GB |

- **RocksDB.** Harper's rocksdb-js is the only maintained RocksDB binding with synchronous reads.
  (The others are callback or Promise only, unmaintained, or crash on Node 22.) It is slower than
  LMDB at writes, random reads, scans, and starting query workers, and about as fast to load.
- **Turso Database** and **libSQL**, as engines of the SQLite store, both write nodes more slowly
  than the built-in `node:sqlite`.
  - Turso writes 16× slower in a plain insert test (106 µs instead of 6.6 µs per row), and reads
    random nodes more slowly. Its MVCC mode only helps concurrent writers, and makes reads slower.
  - libSQL scans about as fast and reads random nodes at most 14% more slowly.
  - Both load 14–27% faster and start query workers slightly faster. (Ranges against the two
    `node:sqlite` variants of that run.)
- **LevelDB** (classic-level) and **fjall** read synchronously but only write asynchronously. They
  iterate only asynchronously (classic-level) or not at all (fjall).
- **libmdbx.** The maintained binding (mdbxmou) refuses a second open in the same process, so query
  workers can't share it. lmdbx can, but it is abandoned since 2022 and doesn't load in Bun.
- **DuckDB** takes about 1 ms per point lookup (LMDB: a few µs) and 1.4 GB for the nodes. As an
  index next to a key-value store it would only speed up filtered sorts, which are part of the query
  engine's 4–5% of a build's CPU time.
