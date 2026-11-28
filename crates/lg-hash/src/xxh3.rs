//! XXH3-64 and XXH3-128 (xxHash v0.8, default secret, seed 0), hand-written and dependency-free
//! so other crates can vendor-copy this file. Bit-identical to the reference implementation
//! (verified against the `xxhash-rust` crate in tests/parity.rs, every length 0..=4100 plus
//! random lengths).
//!
//! These are *internal* digests (query/html/node digests, image checksums): they are not part of
//! any public little-gatsby/Gatsby output, so adopting them changes only the .cache format.
//!
//! Note on wasm32: the 64x64->128 multiply (`mul128_fold64`) lowers to a `__multi3` libcall
//! (wasm has no wide multiply); the long-input loop (`accumulate_512`) only uses 32x32->64
//! multiplies, which are native `i64.mul`.

const P32_1: u64 = 0x9E37_79B1;
const P32_2: u64 = 0x85EB_CA77;
const P32_3: u64 = 0xC2B2_AE3D;
const P64_1: u64 = 0x9E37_79B1_85EB_CA87;
const P64_2: u64 = 0xC2B2_AE3D_27D4_EB4F;
const P64_3: u64 = 0x1656_67B1_9E37_79F9;
const P64_4: u64 = 0x85EB_CA77_C2B2_AE63;
const P64_5: u64 = 0x27D4_EB2F_1656_67C5;
const PRIME_MX1: u64 = 0x1656_6791_9E37_79F9;
const PRIME_MX2: u64 = 0x9FB2_1C65_1E98_DF25;

/// The default 192-byte secret (kSecret of xxhash.h).
pub const SECRET: [u8; 192] = [
    0xb8, 0xfe, 0x6c, 0x39, 0x23, 0xa4, 0x4b, 0xbe, 0x7c, 0x01, 0x81, 0x2c, 0xf7, 0x21, 0xad, 0x1c,
    0xde, 0xd4, 0x6d, 0xe9, 0x83, 0x90, 0x97, 0xdb, 0x72, 0x40, 0xa4, 0xa4, 0xb7, 0xb3, 0x67, 0x1f,
    0xcb, 0x79, 0xe6, 0x4e, 0xcc, 0xc0, 0xe5, 0x78, 0x82, 0x5a, 0xd0, 0x7d, 0xcc, 0xff, 0x72, 0x21,
    0xb8, 0x08, 0x46, 0x74, 0xf7, 0x43, 0x24, 0x8e, 0xe0, 0x35, 0x90, 0xe6, 0x81, 0x3a, 0x26, 0x4c,
    0x3c, 0x28, 0x52, 0xbb, 0x91, 0xc3, 0x00, 0xcb, 0x88, 0xd0, 0x65, 0x8b, 0x1b, 0x53, 0x2e, 0xa3,
    0x71, 0x64, 0x48, 0x97, 0xa2, 0x0d, 0xf9, 0x4e, 0x38, 0x19, 0xef, 0x46, 0xa9, 0xde, 0xac, 0xd8,
    0xa8, 0xfa, 0x76, 0x3f, 0xe3, 0x9c, 0x34, 0x3f, 0xf9, 0xdc, 0xbb, 0xc7, 0xc7, 0x0b, 0x4f, 0x1d,
    0x8a, 0x51, 0xe0, 0x4b, 0xcd, 0xb4, 0x59, 0x31, 0xc8, 0x9f, 0x7e, 0xc9, 0xd9, 0x78, 0x73, 0x64,
    0xea, 0xc5, 0xac, 0x83, 0x34, 0xd3, 0xeb, 0xc3, 0xc5, 0x81, 0xa0, 0xff, 0xfa, 0x13, 0x63, 0xeb,
    0x17, 0x0d, 0xdd, 0x51, 0xb7, 0xf0, 0xda, 0x49, 0xd3, 0x16, 0x55, 0x26, 0x29, 0xd4, 0x68, 0x9e,
    0x2b, 0x16, 0xbe, 0x58, 0x7d, 0x47, 0xa1, 0xfc, 0x8f, 0xf8, 0xb8, 0xd1, 0x7a, 0xd0, 0x31, 0xce,
    0x45, 0xcb, 0x3a, 0x8f, 0x95, 0x16, 0x04, 0x28, 0xaf, 0xd7, 0xfb, 0xca, 0xbb, 0x4b, 0x40, 0x7e,
];

const STRIPE_LEN: usize = 64;
const SECRET_CONSUME_RATE: usize = 8;
const ACC_NB: usize = 8;
const MIDSIZE_MAX: usize = 240;
const MIDSIZE_STARTOFFSET: usize = 3;
const MIDSIZE_LASTOFFSET: usize = 17;
const SECRET_SIZE_MIN: usize = 136;
const SECRET_MERGEACCS_START: usize = 11;
const SECRET_LASTACC_START: usize = 7;

#[inline(always)]
fn r32(p: &[u8], i: usize) -> u64 {
    u32::from_le_bytes([p[i], p[i + 1], p[i + 2], p[i + 3]]) as u64
}
#[inline(always)]
fn r64(p: &[u8], i: usize) -> u64 {
    u64::from_le_bytes(p[i..i + 8].try_into().unwrap())
}
#[inline(always)]
fn mul128(a: u64, b: u64) -> (u64, u64) {
    let p = (a as u128) * (b as u128);
    (p as u64, (p >> 64) as u64)
}
#[inline(always)]
fn fold64(a: u64, b: u64) -> u64 {
    let (lo, hi) = mul128(a, b);
    lo ^ hi
}
#[inline(always)]
fn xxh64_avalanche(mut h: u64) -> u64 {
    h ^= h >> 33;
    h = h.wrapping_mul(P64_2);
    h ^= h >> 29;
    h = h.wrapping_mul(P64_3);
    h ^ (h >> 32)
}
#[inline(always)]
fn avalanche(mut h: u64) -> u64 {
    h ^= h >> 37;
    h = h.wrapping_mul(PRIME_MX1);
    h ^ (h >> 32)
}
#[inline(always)]
fn rrmxmx(mut h: u64, len: u64) -> u64 {
    h ^= h.rotate_left(49) ^ h.rotate_left(24);
    h = h.wrapping_mul(PRIME_MX2);
    h ^= (h >> 35).wrapping_add(len);
    h = h.wrapping_mul(PRIME_MX2);
    h ^ (h >> 28)
}
#[inline(always)]
fn mix16(p: &[u8], i: usize, s: usize, seed: u64) -> u64 {
    fold64(
        r64(p, i) ^ r64(&SECRET, s).wrapping_add(seed),
        r64(p, i + 8) ^ r64(&SECRET, s + 8).wrapping_sub(seed),
    )
}

// ---- long inputs (> 240 bytes), shared by both widths ----

#[inline(always)]
fn accumulate_512(acc: &mut [u64; ACC_NB], p: &[u8], i: usize, s: usize) {
    for n in 0..ACC_NB {
        let v = r64(p, i + 8 * n);
        let k = v ^ r64(&SECRET, s + 8 * n);
        acc[n ^ 1] = acc[n ^ 1].wrapping_add(v);
        acc[n] = acc[n].wrapping_add((k & 0xffff_ffff).wrapping_mul(k >> 32));
    }
}
#[inline(always)]
fn scramble(acc: &mut [u64; ACC_NB], s: usize) {
    for n in 0..ACC_NB {
        let mut a = acc[n];
        a ^= a >> 47;
        a ^= r64(&SECRET, s + 8 * n);
        acc[n] = a.wrapping_mul(P32_1);
    }
}
fn hash_long(p: &[u8]) -> [u64; ACC_NB] {
    let mut acc = [P32_3, P64_1, P64_2, P64_3, P64_4, P32_2, P64_5, P32_1];
    let len = p.len();
    let stripes_per_block = (SECRET.len() - STRIPE_LEN) / SECRET_CONSUME_RATE;
    let block_len = STRIPE_LEN * stripes_per_block;
    let blocks = (len - 1) / block_len;
    for b in 0..blocks {
        for n in 0..stripes_per_block {
            accumulate_512(&mut acc, p, b * block_len + n * STRIPE_LEN, n * SECRET_CONSUME_RATE);
        }
        scramble(&mut acc, SECRET.len() - STRIPE_LEN);
    }
    let stripes = ((len - 1) - block_len * blocks) / STRIPE_LEN;
    for n in 0..stripes {
        accumulate_512(&mut acc, p, blocks * block_len + n * STRIPE_LEN, n * SECRET_CONSUME_RATE);
    }
    accumulate_512(&mut acc, p, len - STRIPE_LEN, SECRET.len() - STRIPE_LEN - SECRET_LASTACC_START);
    acc
}
fn merge_accs(acc: &[u64; ACC_NB], s: usize, start: u64) -> u64 {
    let mut r = start;
    for n in 0..4 {
        r = r.wrapping_add(fold64(
            acc[2 * n] ^ r64(&SECRET, s + 16 * n),
            acc[2 * n + 1] ^ r64(&SECRET, s + 16 * n + 8),
        ));
    }
    avalanche(r)
}

// ---- XXH3-64 ----

/// XXH3-64 of `p` (seed 0, default secret).
pub fn xxh3_64(p: &[u8]) -> u64 {
    let len = p.len();
    let seed = 0u64;
    let l = len as u64;
    if len <= 16 {
        if len > 8 {
            let bf1 = (r64(&SECRET, 24) ^ r64(&SECRET, 32)).wrapping_add(seed);
            let bf2 = (r64(&SECRET, 40) ^ r64(&SECRET, 48)).wrapping_sub(seed);
            let lo = r64(p, 0) ^ bf1;
            let hi = r64(p, len - 8) ^ bf2;
            let acc = l.wrapping_add(lo.swap_bytes()).wrapping_add(hi).wrapping_add(fold64(lo, hi));
            return avalanche(acc);
        }
        if len >= 4 {
            let seed = seed ^ (((seed as u32).swap_bytes() as u64) << 32);
            let in1 = r32(p, 0);
            let in2 = r32(p, len - 4);
            let bf = (r64(&SECRET, 8) ^ r64(&SECRET, 16)).wrapping_sub(seed);
            let keyed = in2.wrapping_add(in1 << 32) ^ bf;
            return rrmxmx(keyed, l);
        }
        if len > 0 {
            let c1 = p[0] as u32;
            let c2 = p[len >> 1] as u32;
            let c3 = p[len - 1] as u32;
            let combined = (c1 << 16) | (c2 << 24) | c3 | ((len as u32) << 8);
            let bf = (r32(&SECRET, 0) ^ r32(&SECRET, 4)).wrapping_add(seed);
            return xxh64_avalanche(combined as u64 ^ bf);
        }
        return xxh64_avalanche(seed ^ r64(&SECRET, 56) ^ r64(&SECRET, 64));
    }
    if len <= 128 {
        let mut acc = l.wrapping_mul(P64_1);
        if len > 32 {
            if len > 64 {
                if len > 96 {
                    acc = acc.wrapping_add(mix16(p, 48, 96, seed));
                    acc = acc.wrapping_add(mix16(p, len - 64, 112, seed));
                }
                acc = acc.wrapping_add(mix16(p, 32, 64, seed));
                acc = acc.wrapping_add(mix16(p, len - 48, 80, seed));
            }
            acc = acc.wrapping_add(mix16(p, 16, 32, seed));
            acc = acc.wrapping_add(mix16(p, len - 32, 48, seed));
        }
        acc = acc.wrapping_add(mix16(p, 0, 0, seed));
        acc = acc.wrapping_add(mix16(p, len - 16, 16, seed));
        return avalanche(acc);
    }
    if len <= MIDSIZE_MAX {
        let mut acc = l.wrapping_mul(P64_1);
        let rounds = len / 16;
        for i in 0..8 {
            acc = acc.wrapping_add(mix16(p, 16 * i, 16 * i, seed));
        }
        acc = avalanche(acc);
        for i in 8..rounds {
            acc = acc.wrapping_add(mix16(p, 16 * i, 16 * (i - 8) + MIDSIZE_STARTOFFSET, seed));
        }
        acc = acc.wrapping_add(mix16(p, len - 16, SECRET_SIZE_MIN - MIDSIZE_LASTOFFSET, seed));
        return avalanche(acc);
    }
    let acc = hash_long(p);
    merge_accs(&acc, SECRET_MERGEACCS_START, l.wrapping_mul(P64_1))
}

// ---- XXH3-128 ----

#[inline(always)]
fn mix32(acc: (u64, u64), p: &[u8], i1: usize, i2: usize, s: usize, seed: u64) -> (u64, u64) {
    let mut lo = acc.0.wrapping_add(mix16(p, i1, s, seed));
    lo ^= r64(p, i2).wrapping_add(r64(p, i2 + 8));
    let mut hi = acc.1.wrapping_add(mix16(p, i2, s + 16, seed));
    hi ^= r64(p, i1).wrapping_add(r64(p, i1 + 8));
    (lo, hi)
}

/// XXH3-128 of `p` (seed 0, default secret) as (low64, high64).
pub fn xxh3_128(p: &[u8]) -> (u64, u64) {
    let len = p.len();
    let seed = 0u64;
    let l = len as u64;
    if len <= 16 {
        if len > 8 {
            let bfl = (r64(&SECRET, 32) ^ r64(&SECRET, 40)).wrapping_sub(seed);
            let bfh = (r64(&SECRET, 48) ^ r64(&SECRET, 56)).wrapping_add(seed);
            let in_lo = r64(p, 0);
            let mut in_hi = r64(p, len - 8);
            let (mut mlo, mut mhi) = mul128(in_lo ^ in_hi ^ bfl, P64_1);
            mlo = mlo.wrapping_add((l - 1) << 54);
            in_hi ^= bfh;
            mhi = mhi
                .wrapping_add(in_hi)
                .wrapping_add((in_hi as u32 as u64).wrapping_mul(P32_2 - 1));
            mlo ^= mhi.swap_bytes();
            let (hlo, hhi) = mul128(mlo, P64_2);
            let hhi = hhi.wrapping_add(mhi.wrapping_mul(P64_2));
            return (avalanche(hlo), avalanche(hhi));
        }
        if len >= 4 {
            let seed = seed ^ (((seed as u32).swap_bytes() as u64) << 32);
            let in_lo = r32(p, 0);
            let in_hi = r32(p, len - 4);
            let in64 = in_lo.wrapping_add(in_hi << 32);
            let bf = (r64(&SECRET, 16) ^ r64(&SECRET, 24)).wrapping_add(seed);
            let keyed = in64 ^ bf;
            let (mut mlo, mut mhi) = mul128(keyed, P64_1.wrapping_add(l << 2));
            mhi = mhi.wrapping_add(mlo << 1);
            mlo ^= mhi >> 3;
            mlo ^= mlo >> 35;
            mlo = mlo.wrapping_mul(PRIME_MX2);
            mlo ^= mlo >> 28;
            return (mlo, avalanche(mhi));
        }
        if len > 0 {
            let c1 = p[0] as u32;
            let c2 = p[len >> 1] as u32;
            let c3 = p[len - 1] as u32;
            let cl = (c1 << 16) | (c2 << 24) | c3 | ((len as u32) << 8);
            let ch = cl.swap_bytes().rotate_left(13);
            let bfl = (r32(&SECRET, 0) ^ r32(&SECRET, 4)).wrapping_add(seed);
            let bfh = (r32(&SECRET, 8) ^ r32(&SECRET, 12)).wrapping_sub(seed);
            return (xxh64_avalanche(cl as u64 ^ bfl), xxh64_avalanche(ch as u64 ^ bfh));
        }
        return (
            xxh64_avalanche(seed ^ r64(&SECRET, 64) ^ r64(&SECRET, 72)),
            xxh64_avalanche(seed ^ r64(&SECRET, 80) ^ r64(&SECRET, 88)),
        );
    }
    let finish = |acc: (u64, u64)| {
        let lo = acc.0.wrapping_add(acc.1);
        let hi = acc
            .0
            .wrapping_mul(P64_1)
            .wrapping_add(acc.1.wrapping_mul(P64_4))
            .wrapping_add(l.wrapping_sub(seed).wrapping_mul(P64_2));
        (avalanche(lo), 0u64.wrapping_sub(avalanche(hi)))
    };
    if len <= 128 {
        let mut acc = (l.wrapping_mul(P64_1), 0);
        if len > 32 {
            if len > 64 {
                if len > 96 {
                    acc = mix32(acc, p, 48, len - 64, 96, seed);
                }
                acc = mix32(acc, p, 32, len - 48, 64, seed);
            }
            acc = mix32(acc, p, 16, len - 32, 32, seed);
        }
        acc = mix32(acc, p, 0, len - 16, 0, seed);
        return finish(acc);
    }
    if len <= MIDSIZE_MAX {
        let mut acc = (l.wrapping_mul(P64_1), 0);
        for i in 0..4 {
            acc = mix32(acc, p, 32 * i, 32 * i + 16, 32 * i, seed);
        }
        acc = (avalanche(acc.0), avalanche(acc.1));
        for i in 4..len / 32 {
            acc = mix32(acc, p, 32 * i, 32 * i + 16, MIDSIZE_STARTOFFSET + 32 * (i - 4), seed);
        }
        acc = mix32(
            acc,
            p,
            len - 16,
            len - 32,
            SECRET_SIZE_MIN - MIDSIZE_LASTOFFSET - 16,
            0u64.wrapping_sub(seed),
        );
        return finish(acc);
    }
    let acc = hash_long(p);
    (
        merge_accs(&acc, SECRET_MERGEACCS_START, l.wrapping_mul(P64_1)),
        merge_accs(
            &acc,
            SECRET.len() - STRIPE_LEN - SECRET_MERGEACCS_START,
            !(l.wrapping_mul(P64_2)),
        ),
    )
}

/// Canonical (big-endian) lowercase hex of an XXH3-64 digest: 16 chars.
pub fn hex64(h: u64) -> [u8; 16] {
    let mut out = [0u8; 16];
    let b = h.to_be_bytes();
    for i in 0..8 {
        out[2 * i] = crate::sha1::HEX[(b[i] >> 4) as usize];
        out[2 * i + 1] = crate::sha1::HEX[(b[i] & 15) as usize];
    }
    out
}

/// Canonical hex of an XXH3-128 digest (high64 then low64, big-endian): 32 chars.
pub fn hex128(h: (u64, u64)) -> [u8; 32] {
    let mut out = [0u8; 32];
    out[..16].copy_from_slice(&hex64(h.1));
    out[16..].copy_from_slice(&hex64(h.0));
    out
}
