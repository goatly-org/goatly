//! The zero-parse index image: the index's columns as raw little-endian sections. Loading checks
//! the header (and optionally a checksum) and points the columns at the sections: no per-entry
//! parse, no hashing, no allocation proportional to the nodes. The writer copies a column on its
//! first change (see `Col`).
//!
//! ```text
//! header (64 B): magic "LGIM", u32 version, u32 kind (1: node index), u32 sectionCount,
//!   u64 generation, u64 schemaHash, u64 checksum, u32 gen, u32 maxCounter, u32 live, u32 tick,
//!   u64 reserved
//! section table: sectionCount × { u32 kind, u32 0, u64 offset, u64 length }
//! sections, each 8-aligned
//! checksum = hash64(bytes[40..], seed = hash64(bytes[0..32]))
//! ```

use crate::col::{Col, ImageBuf, Pod};
use crate::hash::hash64;
use crate::index::{flag, NodeIndex, TypeList};

pub const MAGIC: &[u8; 4] = b"LGIM";
pub const VERSION: u32 = 1;
pub const KIND_NODE_INDEX: u32 = 1;
const HEADER: usize = 64;

#[repr(u32)]
#[derive(Clone, Copy)]
enum Sec {
    Rows = 1,
    Uuids = 2,
    Strs = 3,
    Arena = 4,
    Slots = 5,
    Order = 6,
    TypeOrds = 7,
    TypeMeta = 8,
    Names = 9,
}
const SECTIONS: usize = 9;

fn checksum(b: &[u8]) -> u64 {
    hash64(&b[40..], hash64(&b[..32], 0x11))
}

fn pad8(v: &mut Vec<u8>) {
    while v.len() % 8 != 0 {
        v.push(0);
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ImageError {
    Short,
    Magic,
    Version,
    Kind,
    Checksum,
    Section,
}

impl NodeIndex {
    /// Seals the index (drops tombstones), marks everything persisted, starts a new generation and
    /// returns the image bytes.
    pub fn serialize_image(&mut self, schema_hash: u64) -> Vec<u8> {
        self.seal();
        if self.dirty > 0 {
            for r in self.rows.vec() {
                r.flags &= !(flag::DIRTY | flag::APPENDED);
            }
            self.dirty = 0;
        }
        self.generation += 1;
        self.persisted_rows = self.rows.len() as u32;
        self.persisted_order = self.order.len() as u32;
        self.persisted_types = self.types.len() as u32;
        self.persisted_owners = self.owner_names.len() as u32;

        let mut type_ords: Vec<u8> = Vec::new();
        let mut meta: Vec<[u32; 4]> = Vec::with_capacity(self.types.len());
        let mut at = 0u32;
        for t in &self.types {
            type_ords.extend_from_slice(t.ords.bytes());
            meta.push([at, t.ords.len() as u32, t.live, t.tick]);
            at += t.ords.len() as u32;
        }
        let meta = Col::Own(meta);
        let mut names = Vec::new();
        names.extend_from_slice(&(self.type_names.len() as u32).to_le_bytes());
        names.extend_from_slice(&(self.owner_names.len() as u32).to_le_bytes());
        for n in self.type_names.iter().chain(self.owner_names.iter()) {
            names.extend_from_slice(&(n.len() as u32).to_le_bytes());
            names.extend_from_slice(n.as_bytes());
        }
        let parts: [(Sec, &[u8]); SECTIONS] = [
            (Sec::Rows, self.rows.bytes()),
            (Sec::Uuids, self.uuids.bytes()),
            (Sec::Strs, self.strs.bytes()),
            (Sec::Arena, self.arena.bytes()),
            (Sec::Slots, self.slots.bytes()),
            (Sec::Order, self.order.bytes()),
            (Sec::TypeOrds, &type_ords),
            (Sec::TypeMeta, meta.bytes()),
            (Sec::Names, &names),
        ];
        let total: usize = HEADER + 24 * SECTIONS + parts.iter().map(|(_, b)| b.len() + 8).sum::<usize>();
        let mut out = Vec::with_capacity(total);
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&VERSION.to_le_bytes());
        out.extend_from_slice(&KIND_NODE_INDEX.to_le_bytes());
        out.extend_from_slice(&(SECTIONS as u32).to_le_bytes());
        out.extend_from_slice(&self.generation.to_le_bytes());
        out.extend_from_slice(&schema_hash.to_le_bytes());
        out.extend_from_slice(&0u64.to_le_bytes()); // checksum, below
        out.extend_from_slice(&self.gen.to_le_bytes());
        out.extend_from_slice(&self.max_counter.to_le_bytes());
        out.extend_from_slice(&self.live.to_le_bytes());
        out.extend_from_slice(&self.tick.to_le_bytes());
        out.extend_from_slice(&0u64.to_le_bytes());
        let table = out.len();
        out.resize(table + 24 * SECTIONS, 0);
        for (i, (kind, bytes)) in parts.iter().enumerate() {
            pad8(&mut out);
            let off = out.len() as u64;
            out.extend_from_slice(bytes);
            let e = table + 24 * i;
            out[e..e + 4].copy_from_slice(&(*kind as u32).to_le_bytes());
            out[e + 8..e + 16].copy_from_slice(&off.to_le_bytes());
            out[e + 16..e + 24].copy_from_slice(&(bytes.len() as u64).to_le_bytes());
        }
        pad8(&mut out);
        let sum = checksum(&out);
        out[32..40].copy_from_slice(&sum.to_le_bytes());
        out
    }

    /// Replaces the index with the image in `buf` (which it keeps: the columns are views of it).
    /// On error the index is left empty.
    pub fn load_image(&mut self, buf: ImageBuf, verify: bool) -> Result<(), ImageError> {
        *self = NodeIndex::new();
        // (the views must not outlive `buf`: on error the index is reset before `buf` is dropped)
        match self.load_views(buf.bytes(), verify) {
            Ok(()) => {
                self.image = Some(buf);
                Ok(())
            }
            Err(e) => {
                *self = NodeIndex::new();
                Err(e)
            }
        }
    }

    fn load_views(&mut self, b: &[u8], verify: bool) -> Result<(), ImageError> {
        let u32at = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
        let u64at = |o: usize| u64::from_le_bytes(b[o..o + 8].try_into().unwrap());
        if b.len() < HEADER + 24 * SECTIONS {
            return Err(ImageError::Short);
        }
        if &b[..4] != MAGIC {
            return Err(ImageError::Magic);
        }
        if u32at(4) != VERSION {
            return Err(ImageError::Version);
        }
        if u32at(8) != KIND_NODE_INDEX || u32at(12) as usize != SECTIONS {
            return Err(ImageError::Kind);
        }
        if verify && checksum(b) != u64at(32) {
            return Err(ImageError::Checksum);
        }
        let mut sec: [&[u8]; SECTIONS + 1] = [&[]; SECTIONS + 1];
        for i in 0..SECTIONS {
            let e = HEADER + 24 * i;
            let kind = u32at(e) as usize;
            let (off, len) = (u64at(e + 8) as usize, u64at(e + 16) as usize);
            if kind == 0 || kind > SECTIONS || off % 8 != 0 || off.checked_add(len).map_or(true, |end| end > b.len()) {
                return Err(ImageError::Section);
            }
            sec[kind] = &b[off..off + len];
        }
        // SAFETY: the sections are 8-aligned inside `buf` (ImageBuf is 8-aligned), which the index
        // keeps in `self.image` for as long as the views exist (dropped after the columns).
        unsafe fn view<T: Pod>(s: &[u8]) -> Result<Col<T>, ImageError> {
            Col::from_image(s).ok_or(ImageError::Section)
        }
        let names = sec[Sec::Names as usize];
        let meta: Col<[u32; 4]>;
        unsafe {
            self.rows = view(sec[Sec::Rows as usize])?;
            self.uuids = view(sec[Sec::Uuids as usize])?;
            self.strs = view(sec[Sec::Strs as usize])?;
            self.arena = view(sec[Sec::Arena as usize])?;
            self.slots = view(sec[Sec::Slots as usize])?;
            self.order = view(sec[Sec::Order as usize])?;
            meta = view(sec[Sec::TypeMeta as usize])?;
        }
        let ords = sec[Sec::TypeOrds as usize];
        if !self.slots.len().is_power_of_two() && !self.slots.is_empty() || self.slots.len() < self.rows.len() {
            return Err(ImageError::Section);
        }
        // names (a few dozen strings: parsed)
        let rd = |o: usize| -> Result<u32, ImageError> {
            names.get(o..o + 4).map(|s| u32::from_le_bytes(s.try_into().unwrap())).ok_or(ImageError::Section)
        };
        let (nt, no) = (rd(0)? as usize, rd(4)? as usize);
        let mut at = 8;
        let mut strs = Vec::with_capacity(nt + no);
        for _ in 0..nt + no {
            let len = rd(at)? as usize;
            let s = names.get(at + 4..at + 4 + len).ok_or(ImageError::Section)?;
            strs.push(String::from_utf8(s.to_vec()).map_err(|_| ImageError::Section)?);
            at += 4 + len;
        }
        self.owner_names = strs.split_off(nt);
        self.type_names = strs;
        if meta.len() != nt {
            return Err(ImageError::Section);
        }
        for &[off, len, live, tick] in meta.as_slice() {
            let (s, e) = (off as usize * 4, (off as usize + len as usize) * 4);
            let part = ords.get(s..e).ok_or(ImageError::Section)?;
            // SAFETY: as above (4-aligned: the section is 8-aligned, offsets are in u32 units)
            let list = unsafe { view::<u32>(part)? };
            self.types.push(TypeList { ords: list, live, tick });
        }
        self.generation = u64at(16);
        self.gen = u32at(40).max(1);
        self.max_counter = u32at(44);
        self.live = u32at(48);
        self.tick = u32at(52);
        self.persisted_rows = self.rows.len() as u32;
        self.persisted_order = self.order.len() as u32;
        self.persisted_types = self.types.len() as u32;
        self.persisted_owners = self.owner_names.len() as u32;
        self.rebuild_view();
        Ok(())
    }

    /// the schema hash an image was written with (without loading it)
    pub fn image_schema_hash(b: &[u8]) -> Option<u64> {
        (b.len() >= HEADER && &b[..4] == MAGIC).then(|| u64::from_le_bytes(b[24..32].try_into().unwrap()))
    }
}
