//! The index log: the changes since the last image (or frame) as one frame per persist, appended
//! to a log file. Fixed 64-byte entries (strings in a frame-local area after them), a CRC-32 per
//! frame; replay stops at the first incomplete or corrupt frame (a torn tail is ignored, and the
//! caller truncates the file to the bytes consumed), or at a frame of another image generation.
//!
//! ```text
//! frame header (32 B): u32 magic "LGFR", u32 entryCount, u32 strBytes, u32 crc32 (of the frame
//!   with this field zeroed), u64 baseGeneration, u32 maxCounter, u32 frameBytes
//! entries (64 B): u8 op, u8 0, u16 flags, u16 type, u16 owner, u32 ord, u32 parent, u32 len,
//!   u16 seg, u16 0, u64 off, u64 nodeDigest, [16] payload, u64 0
//! strings (padded to 8)
//! ```
//! Entries come in this order: new type names, new owner names, new ids (ordinals in order,
//! placeholders included), deletes, updates in place, then (re)appends in insertion order: the
//! replay gives the same ordinals and the same insertion order (like `logEntriesSince`).

use crate::hash::{crc32, crc32_update};
use crate::index::{flag, Key, NodeIndex, Row, TOMB};

pub const FRAME_MAGIC: &[u8; 4] = b"LGFR";
const FH: usize = 32;
const FE: usize = 64;

const NEW_TYPE: u8 = 1;
const NEW_OWNER: u8 = 2;
const NEW_ID: u8 = 3;
const DEL: u8 = 4;
const UPD: u8 = 5;
const APP: u8 = 6;

struct Writer {
    ents: Vec<u8>,
    strs: Vec<u8>,
    count: u32,
}

impl Writer {
    fn str_ref(&mut self, s: &[u8]) -> [u8; 16] {
        let mut p = [0u8; 16];
        p[..4].copy_from_slice(&(self.strs.len() as u32).to_le_bytes());
        p[4..8].copy_from_slice(&(s.len() as u32).to_le_bytes());
        self.strs.extend_from_slice(s);
        p
    }
    fn entry(&mut self, op: u8, ord: u32, r: &Row, flags: u16, payload: [u8; 16]) {
        let mut e = [0u8; FE];
        e[0] = op;
        e[2..4].copy_from_slice(&flags.to_le_bytes());
        e[4..6].copy_from_slice(&r.ty.to_le_bytes());
        e[6..8].copy_from_slice(&r.owner.to_le_bytes());
        e[8..12].copy_from_slice(&ord.to_le_bytes());
        e[12..16].copy_from_slice(&r.parent.to_le_bytes());
        e[16..20].copy_from_slice(&r.len.to_le_bytes());
        e[20..22].copy_from_slice(&r.seg.to_le_bytes());
        e[24..32].copy_from_slice(&r.off.to_le_bytes());
        e[32..40].copy_from_slice(&r.node_digest.to_le_bytes());
        e[40..56].copy_from_slice(&payload);
        self.ents.extend_from_slice(&e);
        self.count += 1;
    }
}

fn frame_crc(f: &[u8]) -> u32 {
    crc32_update(crc32_update(crc32(&f[..12]), &[0; 4]), &f[16..])
}

impl NodeIndex {
    fn state_entry(&self, w: &mut Writer, op: u8, ord: u32) {
        let r = *self.row(ord);
        let mut flags = r.flags & flag::PERSISTED;
        let payload = if r.flags & flag::DIGEST_STR != 0 {
            let mut d = Vec::new();
            self.digest_text(ord, &mut d);
            w.str_ref(&d)
        } else if r.flags & flag::DIGEST_HEX != 0 {
            r.digest
        } else {
            flags &= !(flag::DIGEST_HEX | flag::DIGEST_STR);
            [0; 16]
        };
        w.entry(op, ord, &r, flags, payload);
    }

    /// The changes since the last persist as a log frame (empty when nothing changed); marks them
    /// persisted.
    pub fn append_log_frame(&mut self) -> Vec<u8> {
        let mut w = Writer { ents: Vec::new(), strs: Vec::new(), count: 0 };
        let blank = Row::default();
        for t in self.persisted_types as usize..self.type_names.len() {
            let p = w.str_ref(self.type_names[t].as_bytes());
            w.entry(NEW_TYPE, t as u32, &blank, 0, p);
        }
        for o in self.persisted_owners as usize..self.owner_names.len() {
            let p = w.str_ref(self.owner_names[o].as_bytes());
            w.entry(NEW_OWNER, o as u32, &blank, 0, p);
        }
        for ord in self.persisted_rows..self.rows.len() as u32 {
            let r = *self.row(ord);
            let p = if r.flags & flag::ID_STR != 0 {
                let s = self.str_bytes(r.id).to_vec();
                w.str_ref(&s)
            } else {
                self.uuids.get(r.id as usize)
            };
            w.entry(NEW_ID, ord, &blank, r.flags & flag::ID_STR, p);
        }
        if self.dirty > 0 {
            for ord in 0..self.rows.len() as u32 {
                let f = self.row(ord).flags;
                if f & flag::DIRTY == 0 {
                    continue;
                }
                if f & flag::LIVE == 0 {
                    if f & flag::DELETED != 0 {
                        w.entry(DEL, ord, &blank, 0, [0; 16]);
                    }
                } else if f & flag::APPENDED == 0 {
                    self.state_entry(&mut w, UPD, ord);
                }
            }
        }
        let tail: Vec<u32> = self.order.as_slice()[self.persisted_order as usize..]
            .iter()
            .copied()
            .filter(|&o| o != TOMB)
            .collect();
        for ord in tail {
            self.state_entry(&mut w, APP, ord);
        }
        if self.dirty > 0 {
            for r in self.rows.vec() {
                r.flags &= !(flag::DIRTY | flag::APPENDED);
            }
            self.dirty = 0;
        }
        self.persisted_rows = self.rows.len() as u32;
        self.persisted_order = self.order.len() as u32;
        self.persisted_types = self.types.len() as u32;
        self.persisted_owners = self.owner_names.len() as u32;
        if w.count == 0 {
            return Vec::new();
        }
        let str_len = w.strs.len();
        while w.strs.len() % 8 != 0 {
            w.strs.push(0);
        }
        let total = FH + w.ents.len() + w.strs.len();
        let mut f = Vec::with_capacity(total);
        f.extend_from_slice(FRAME_MAGIC);
        f.extend_from_slice(&w.count.to_le_bytes());
        f.extend_from_slice(&(str_len as u32).to_le_bytes());
        f.extend_from_slice(&0u32.to_le_bytes());
        f.extend_from_slice(&self.generation.to_le_bytes());
        f.extend_from_slice(&self.max_counter.to_le_bytes());
        f.extend_from_slice(&(total as u32).to_le_bytes());
        f.extend_from_slice(&w.ents);
        f.extend_from_slice(&w.strs);
        let crc = frame_crc(&f);
        f[12..16].copy_from_slice(&crc.to_le_bytes());
        f
    }

    /// Applies the complete frames of `log` that continue this index's generation. Returns the
    /// bytes of the frames applied (the log's valid prefix) and their number.
    pub fn replay_frames(&mut self, log: &[u8]) -> (usize, u32) {
        let mut at = 0usize;
        let mut frames = 0u32;
        while log.len() - at >= FH {
            let f = &log[at..];
            let u32at = |o: usize| u32::from_le_bytes(f[o..o + 4].try_into().unwrap());
            if &f[..4] != FRAME_MAGIC {
                break;
            }
            let (count, str_len, total) = (u32at(4) as usize, u32at(8) as usize, u32at(28) as usize);
            let expect = count.checked_mul(FE).and_then(|n| n.checked_add(FH + str_len.div_ceil(8) * 8));
            if expect != Some(total) || total > f.len() {
                break;
            }
            let f = &f[..total];
            if frame_crc(f) != u32at(12) {
                break;
            }
            if u64::from_le_bytes(f[16..24].try_into().unwrap()) != self.generation {
                break;
            }
            if !self.apply_frame(f, count) {
                break;
            }
            self.max_counter = self.max_counter.max(u32at(24));
            at += total;
            frames += 1;
        }
        self.persisted_rows = self.rows.len() as u32;
        self.persisted_order = self.order.len() as u32;
        self.persisted_types = self.types.len() as u32;
        self.persisted_owners = self.owner_names.len() as u32;
        (at, frames)
    }

    fn apply_frame(&mut self, f: &[u8], count: usize) -> bool {
        let strs = &f[FH + count * FE..];
        let sref = |p: &[u8]| -> Option<&[u8]> {
            let off = u32::from_le_bytes(p[..4].try_into().unwrap()) as usize;
            let len = u32::from_le_bytes(p[4..8].try_into().unwrap()) as usize;
            strs.get(off..off.checked_add(len)?)
        };
        for i in 0..count {
            let e = &f[FH + i * FE..FH + (i + 1) * FE];
            let u16at = |o: usize| u16::from_le_bytes(e[o..o + 2].try_into().unwrap());
            let u32at = |o: usize| u32::from_le_bytes(e[o..o + 4].try_into().unwrap());
            let u64at = |o: usize| u64::from_le_bytes(e[o..o + 8].try_into().unwrap());
            let (op, flags, ty, owner, ord) = (e[0], u16at(2), u16at(4), u16at(6), u32at(8));
            let payload: [u8; 16] = e[40..56].try_into().unwrap();
            match op {
                NEW_TYPE | NEW_OWNER => {
                    let Some(name) = sref(&payload).and_then(|s| core::str::from_utf8(s).ok()) else { return false };
                    let got = if op == NEW_TYPE { self.intern_type(name) } else { self.intern_owner(name) };
                    if got as u32 != ord {
                        return false;
                    }
                }
                NEW_ID => {
                    if ord as usize != self.rows.len() {
                        return false;
                    }
                    let got = if flags & flag::ID_STR != 0 {
                        let Some(s) = sref(&payload) else { return false };
                        let s = s.to_vec();
                        self.intern_key(Key::Str(&s))
                    } else {
                        self.intern_key(Key::Uuid(payload))
                    };
                    if got != ord {
                        return false;
                    }
                }
                DEL | UPD | APP => {
                    if ord as usize >= self.rows.len() {
                        return false;
                    }
                    if op == DEL {
                        if self.is_live(ord) {
                            self.unlink_raw(ord);
                        }
                        self.replay_set_deleted(ord);
                        continue;
                    }
                    if (ty as usize) >= self.types.len() {
                        return false;
                    }
                    if op == APP {
                        if self.is_live(ord) {
                            self.unlink_raw(ord);
                        }
                        self.append_raw(ord, ty);
                    } else if !self.is_live(ord) || self.row(ord).ty != ty {
                        return false;
                    }
                    let digest = if flags & flag::DIGEST_STR != 0 {
                        let Some(s) = sref(&payload) else { return false };
                        Some(s.to_vec())
                    } else {
                        None
                    };
                    self.replay_state(ord, flags, owner, u32at(12), u32at(16), u16at(20), u64at(24), u64at(32), payload, digest);
                }
                _ => return false,
            }
        }
        true
    }
}
