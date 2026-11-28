//! SHA-1 (FIPS 180-4), hand-written, no_std-friendly. Used for the bit-identical public hashes
//! (UUID v5 node ids) and, for comparison only, the `hashString` digest of build/incremental.ts.
//! Not a security primitive here: node ids are a stable naming scheme, not a MAC.

const H0: [u32; 5] = [0x6745_2301, 0xEFCD_AB89, 0x98BA_DCFE, 0x1032_5476, 0xC3D2_E1F0];

#[inline(always)]
fn compress(state: &mut [u32; 5], block: &[u8]) {
    let mut w = [0u32; 80];
    for i in 0..16 {
        w[i] = u32::from_be_bytes([block[4 * i], block[4 * i + 1], block[4 * i + 2], block[4 * i + 3]]);
    }
    for i in 16..80 {
        w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
    }
    let [mut a, mut b, mut c, mut d, mut e] = *state;
    // (four loops of 20 rounds instead of a match per round: lets LLVM unroll each, ~2x on wasm)
    macro_rules! rounds {
        ($from:expr, $k:expr, $f:expr) => {
            for &wi in &w[$from..$from + 20] {
                let f: u32 = $f(b, c, d);
                let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add($k).wrapping_add(wi);
                e = d;
                d = c;
                c = b.rotate_left(30);
                b = a;
                a = t;
            }
        };
    }
    rounds!(0, 0x5A82_7999, |b: u32, c: u32, d: u32| d ^ (b & (c ^ d)));
    rounds!(20, 0x6ED9_EBA1, |b: u32, c: u32, d: u32| b ^ c ^ d);
    rounds!(40, 0x8F1B_BCDC, |b: u32, c: u32, d: u32| (b & c) | (d & (b | c)));
    rounds!(60, 0xCA62_C1D6, |b: u32, c: u32, d: u32| b ^ c ^ d);
    state[0] = state[0].wrapping_add(a);
    state[1] = state[1].wrapping_add(b);
    state[2] = state[2].wrapping_add(c);
    state[3] = state[3].wrapping_add(d);
    state[4] = state[4].wrapping_add(e);
}

/// Incremental SHA-1 (so UUID v5 can hash namespace ++ name without concatenating).
#[derive(Clone)]
pub struct Sha1 {
    state: [u32; 5],
    buf: [u8; 64],
    buf_len: usize,
    total: u64,
}

impl Default for Sha1 {
    fn default() -> Self {
        Self::new()
    }
}

impl Sha1 {
    pub fn new() -> Self {
        Sha1 { state: H0, buf: [0; 64], buf_len: 0, total: 0 }
    }

    pub fn update(&mut self, mut data: &[u8]) {
        self.total += data.len() as u64;
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len < 64 {
                return;
            }
            let block = self.buf;
            compress(&mut self.state, &block);
            self.buf_len = 0;
        }
        let mut chunks = data.chunks_exact(64);
        for block in &mut chunks {
            compress(&mut self.state, block);
        }
        let rest = chunks.remainder();
        self.buf[..rest.len()].copy_from_slice(rest);
        self.buf_len = rest.len();
    }

    pub fn finish(mut self) -> [u8; 20] {
        let bits = self.total.wrapping_mul(8);
        let mut pad = [0u8; 72];
        pad[0] = 0x80;
        let pad_len = if self.buf_len < 56 { 56 - self.buf_len } else { 120 - self.buf_len };
        pad[pad_len..pad_len + 8].copy_from_slice(&bits.to_be_bytes());
        // (update() also counts the padding into total; total is not used after this)
        self.update(&pad[..pad_len + 8]);
        let mut out = [0u8; 20];
        for (i, w) in self.state.iter().enumerate() {
            out[4 * i..4 * i + 4].copy_from_slice(&w.to_be_bytes());
        }
        out
    }
}

/// SHA-1 of `data`.
pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h = Sha1::new();
    h.update(data);
    h.finish()
}

pub const HEX: &[u8; 16] = b"0123456789abcdef";

/// The first 16 lowercase hex chars of SHA-1(data): `hashString` of build/incremental.ts.
pub fn sha1_16hex(data: &[u8]) -> [u8; 16] {
    let d = sha1(data);
    let mut out = [0u8; 16];
    for i in 0..8 {
        out[2 * i] = HEX[(d[i] >> 4) as usize];
        out[2 * i + 1] = HEX[(d[i] & 15) as usize];
    }
    out
}
