//! Native parity tests. Golden values were produced by the real TS implementation
//! (packages/little-gatsby/dist/node/utils/{create-node-id,partition-hash,murmurhash}.js and
//! node:crypto); bench/hash-parity.mjs checks the .wasm against the TS on 1M+ generated inputs.

use lg_hash::*;

fn utf16(parts: &[&str]) -> Vec<u16> {
    let mut v = Vec::new();
    for (i, p) in parts.iter().enumerate() {
        if i > 0 {
            v.push(0);
        }
        v.extend(p.encode_utf16());
    }
    v
}

#[test]
fn create_node_id_golden() {
    let long = "x".repeat(5000);
    let cases: &[(&str, &str, &str)] = &[
        ("", "", "2c3e624a-5b35-5c6a-818b-f6db49925fd8"),
        ("Post-1", "", "79763dc2-1a5a-523b-bb87-fb4f12400ec3"),
        ("", "plugin-x", "77c528d7-8a09-5251-a2be-56a1eb70b06c"),
        ("BenchmarkApiSync", "", "75d3b767-0f48-5092-ba78-9d85a779277b"),
        ("héllo wörld ✓ 😀", "gatsby-source-api", "6d4c207c-9df2-58d8-b699-19b06cfea4c8"),
        ("LONG", "", "6eee3efd-5872-5f23-a8d0-f6fe8fc37992"),
        ("Author-7", "a", "66d1d292-7c47-59d6-87af-f4bfed7d51d0"),
    ];
    for &(name, ns, want) in cases {
        let name = if name == "LONG" { long.as_str() } else { name };
        let got = create_node_id(name.as_bytes(), &Namespace::gatsby(ns.as_bytes()));
        assert_eq!(std::str::from_utf8(&got).unwrap(), want, "{name:.20} / {ns}");
    }
}

#[test]
fn uuidv5_rfc_example() {
    // the uuid package's README example: v5("www.example.com", DNS namespace)
    let dns = [0x6b, 0xa7, 0xb8, 0x10, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8];
    assert_eq!(&uuidv5(b"www.example.com", &dns), b"2ed6657d-e927-568b-95e1-2665a8aea6a2");
}

#[test]
fn partition_hash_golden() {
    let cases: &[(&[&str], u32)] = &[
        (&[""], 2872998923),
        (&["a"], 444641715),
        (&["node-1"], 2865264164),
        (&["node-2"], 2899805412),
        (&["Post", "abc"], 1410656051),
        (&["héllo", "😀"], 81053199),
    ];
    for &(parts, want) in cases {
        assert_eq!(partition_hash_utf16(&utf16(parts)), want, "{parts:?}");
    }
}

#[test]
fn murmur2_golden() {
    let cases: &[(&str, u32, u32)] = &[
        ("", 0, 275804818),
        ("a", 2456313694, 1148686264),
        ("ab", 446775395, 3855859532),
        ("abc", 324500635, 3658290176),
        ("abcd", 646393889, 2000215727),
        ("abcde", 1594468574, 2887277479),
        ("query { site { siteMetadata { title } } }", 510934203, 2834377441),
    ];
    for &(s, h0, h42) in cases {
        assert_eq!(murmur2(s.as_bytes(), 0), h0, "{s}");
        assert_eq!(murmur2(s.as_bytes(), 42), h42, "{s}");
    }
}

#[test]
fn sha1_vectors() {
    assert_eq!(&sha1::sha1_16hex(b""), b"da39a3ee5e6b4b0d");
    assert_eq!(&sha1::sha1_16hex(b"abc"), b"a9993e364706816a");
    assert_eq!(&sha1::sha1_16hex("x".repeat(1000).as_bytes()), b"c3efa690fa3fdd2e");
    // FIPS 180 two-block message, and one million 'a' (every padding boundary is crossed by the
    // length sweep in bench/hash-parity.mjs against node:crypto)
    let d = sha1::sha1(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq");
    assert_eq!(d[..4], [0x84, 0x98, 0x3e, 0x44]);
    let d = sha1::sha1(&vec![b'a'; 1_000_000]);
    assert_eq!(d[..4], [0x34, 0xaa, 0x97, 0x3c]);
    // incremental updates of every split give the same digest
    let msg: Vec<u8> = (0..300u32).map(|i| (i * 7) as u8).collect();
    let whole = sha1::sha1(&msg);
    for split in 0..msg.len() {
        let mut h = sha1::Sha1::new();
        h.update(&msg[..split]);
        h.update(&msg[split..]);
        assert_eq!(h.finish(), whole, "split {split}");
    }
}

/// a tiny deterministic generator (xorshift64*)
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }
}

#[test]
fn xxh3_matches_reference() {
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let data: Vec<u8> = (0..70_000).map(|_| rng.next() as u8).collect();
    // every length through all branches (0, 1-3, 4-8, 9-16, 17-128, 129-240, >240 incl. block
    // and stripe boundaries), at an odd offset too
    for len in 0..=4100 {
        for off in [0usize, 3] {
            let p = &data[off..off + len];
            assert_eq!(xxh3::xxh3_64(p), xxhash_rust::xxh3::xxh3_64(p), "64 len {len} off {off}");
            let want = xxhash_rust::xxh3::xxh3_128(p);
            let got = xxh3::xxh3_128(p);
            assert_eq!(((got.1 as u128) << 64) | got.0 as u128, want, "128 len {len} off {off}");
        }
    }
    for _ in 0..2000 {
        let len = (rng.next() % 65_000) as usize;
        let p = &data[..len];
        assert_eq!(xxh3::xxh3_64(p), xxhash_rust::xxh3::xxh3_64(p), "64 len {len}");
        let got = xxh3::xxh3_128(p);
        assert_eq!(((got.1 as u128) << 64) | got.0 as u128, xxhash_rust::xxh3::xxh3_128(p), "128 len {len}");
    }
}

#[test]
fn xxh3_hex_is_canonical() {
    // XXH3_64bits("") = 2d06800538d394c2 and XXH3_128bits("") = 99aa06d3014798d86001c324468d497f
    assert_eq!(&xxh3::hex64(xxh3::xxh3_64(b"")), b"2d06800538d394c2");
    assert_eq!(&xxh3::hex128(xxh3::xxh3_128(b"")), b"99aa06d3014798d86001c324468d497f");
}
