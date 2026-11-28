//! A fast 64-bit non-cryptographic hash (the wyhash "final4" construction) and a 128-bit variant
//! (two seeds) for content-addressed partition names.
//!
//! The plan names xxh3-64/xxh3-128 for these digests. xxh3 lives in lg-hash, which is written in
//! parallel and has no dependency-free release yet; this crate keeps its own small hash so it builds
//! without new registry dependencies. The digests are internal to the incremental image (a cache
//! format bump either way), so swapping in lg-hash's xxh3 later changes nothing but the bytes.

const P0: u64 = 0xa076_1d64_78bd_642f;
const P1: u64 = 0xe703_7ed1_a0b4_28db;
const P2: u64 = 0x8ebc_6af0_9c88_c6e3;
const P3: u64 = 0x5899_65cc_7537_4cc3;

#[inline(always)]
fn mum(a: u64, b: u64) -> u64 {
    let r = (a as u128).wrapping_mul(b as u128);
    (r as u64) ^ ((r >> 64) as u64)
}

#[inline(always)]
fn r8(p: &[u8], i: usize) -> u64 {
    u64::from_le_bytes(p[i..i + 8].try_into().unwrap())
}

#[inline(always)]
fn r4(p: &[u8], i: usize) -> u64 {
    u32::from_le_bytes(p[i..i + 4].try_into().unwrap()) as u64
}

/// 64-bit hash of `p` with `seed`.
pub fn hash64_seed(p: &[u8], seed: u64) -> u64 {
    let len = p.len();
    let mut seed = seed ^ mum(seed ^ P0, P1);
    let (mut a, mut b);
    if len <= 16 {
        if len >= 4 {
            let q = (len >> 3) << 2;
            a = (r4(p, 0) << 32) | r4(p, q);
            b = (r4(p, len - 4) << 32) | r4(p, len - 4 - q);
        } else if len > 0 {
            a = ((p[0] as u64) << 16) | ((p[len >> 1] as u64) << 8) | p[len - 1] as u64;
            b = 0;
        } else {
            a = 0;
            b = 0;
        }
    } else {
        let mut i = len;
        let mut off = 0;
        if i > 48 {
            let mut s1 = seed;
            let mut s2 = seed;
            while i > 48 {
                seed = mum(r8(p, off) ^ P1, r8(p, off + 8) ^ seed);
                s1 = mum(r8(p, off + 16) ^ P2, r8(p, off + 24) ^ s1);
                s2 = mum(r8(p, off + 32) ^ P3, r8(p, off + 40) ^ s2);
                off += 48;
                i -= 48;
            }
            seed ^= s1 ^ s2;
        }
        while i > 16 {
            seed = mum(r8(p, off) ^ P1, r8(p, off + 8) ^ seed);
            off += 16;
            i -= 16;
        }
        a = r8(p, len - 16);
        b = r8(p, len - 8);
    }
    a ^= P1;
    b ^= seed;
    let r = (a as u128).wrapping_mul(b as u128);
    a = r as u64;
    b = (r >> 64) as u64;
    mum(a ^ P0 ^ len as u64, b ^ P1)
}

#[inline]
pub fn hash64(p: &[u8]) -> u64 {
    hash64_seed(p, 0)
}

/// 128-bit digest (two independent seeds), for content-addressed file names.
pub fn hash128(p: &[u8]) -> [u64; 2] {
    [hash64_seed(p, 0x9e37_79b9_7f4a_7c15), hash64_seed(p, 0xd1b5_4a32_d192_ed03)]
}

/// 32 lowercase hex chars of a 128-bit digest.
pub fn hex128(h: [u64; 2]) -> [u8; 32] {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = [0u8; 32];
    for (w, word) in h.iter().enumerate() {
        for i in 0..16 {
            out[w * 16 + i] = HEX[((word >> (60 - 4 * i)) & 15) as usize];
        }
    }
    out
}

/// Combines two 64-bit values (html digest = mix(chunk/matchPath hash, result hash)).
#[inline]
pub fn mix(a: u64, b: u64) -> u64 {
    let mut buf = [0u8; 16];
    buf[..8].copy_from_slice(&a.to_le_bytes());
    buf[8..].copy_from_slice(&b.to_le_bytes());
    hash64_seed(&buf, 0x2545_f491_4f6c_dd1d)
}

/// Parses today's 16-hex-char digests (`hashString`) losslessly into a u64; anything else is
/// hashed (the comparison only needs equality).
pub fn digest_u64(s: &[u8]) -> u64 {
    if s.len() == 16 {
        let mut v = 0u64;
        for &c in s {
            let d = match c {
                b'0'..=b'9' => c - b'0',
                b'a'..=b'f' => c - b'a' + 10,
                _ => return hash64_seed(s, 7),
            };
            v = (v << 4) | d as u64;
        }
        v
    } else {
        hash64_seed(s, 7)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distinct_and_stable() {
        let mut seen = std::collections::HashSet::new();
        for n in 0..2000u32 {
            let s = format!("/posts/post-{n}/");
            assert!(seen.insert(hash64(s.as_bytes())));
        }
        for len in 0..100 {
            let v: Vec<u8> = (0..len as u8).collect();
            assert_eq!(hash64(&v), hash64(&v.clone()));
            if len > 0 {
                let mut w = v.clone();
                w[len - 1] ^= 1;
                assert_ne!(hash64(&v), hash64(&w));
            }
        }
        assert_eq!(digest_u64(b"0123456789abcdef"), 0x0123_4567_89ab_cdef);
    }
}
