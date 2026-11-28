//! The compact node index: what `LogFileDataStore` keeps in its Maps (addresses, byType, parents,
//! digests, owners, typeIndexes) plus the node bookkeeping of redux/node-changes.ts
//! (nodeChanges/typeTicks), `state.nodesTouched` and the stale-node walk of bootstrap.ts.
//!
//! Every node (and every unknown parent id) gets an ordinal: its row in `rows`. Ordinals never
//! change within a generation; a deleted node keeps its row (flag DELETED) and its id mapping, so a
//! node created again gets its ordinal back.

use crate::col::{Col, ImageBuf, Pod};
use crate::hash::{hash64, hash_uuid};

pub const NONE: u32 = u32::MAX;
/// a deleted entry of `order` or of a type list (compacted by `seal`)
pub const TOMB: u32 = u32::MAX;
pub const NO_OWNER: u16 = u16::MAX;
pub const NO_TYPE: u16 = u16::MAX;

pub mod flag {
    /// a node of the store (getNodeType(id) !== undefined)
    pub const LIVE: u16 = 1;
    /// created or touched in this run (state.nodesTouched)
    pub const TOUCHED: u16 = 2;
    /// was a node, deleted
    pub const DELETED: u16 = 4;
    /// interned as an unknown parent id, never a node
    pub const PLACEHOLDER: u16 = 8;
    /// changed since the last persist (image or log frame)
    pub const DIRTY: u16 = 16;
    /// (re)appended to the insertion order since the last persist
    pub const APPENDED: u16 = 32;
    /// `digest` holds the 16 bytes of a 32-char lowercase hex digest
    pub const DIGEST_HEX: u16 = 64;
    /// `digest` holds [arena off u32, len u32] of a digest string
    pub const DIGEST_STR: u16 = 128;
    /// `seg/off/len` hold the record location (else: pending, not written yet)
    pub const HAS_LOC: u16 = 256;
    /// the id is a utf8 string (`id` indexes `strs`), else a binary UUID (`id` indexes `uuids`)
    pub const ID_STR: u16 = 512;
    /// what a log frame carries of a row's flags
    pub const PERSISTED: u16 = DIGEST_HEX | DIGEST_STR | HAS_LOC;
}

/// One row per ordinal: 64 bytes, no implicit padding (it is written to images as raw bytes).
#[repr(C)]
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Row {
    /// record offset in the data file (segmented: the virtual offset)
    pub off: u64,
    /// hash of the node digest text (see `node_digest`)
    pub node_digest: u64,
    pub digest: [u8; 16],
    /// index into `uuids` or (ID_STR) `strs`
    pub id: u32,
    /// parent ordinal or NONE
    pub parent: u32,
    /// record size in bytes, header included
    pub len: u32,
    /// `mark()` token of the last change (0: restored, not changed in this run)
    pub changed_gen: u32,
    pub type_pos: u32,
    pub order_pos: u32,
    pub ty: u16,
    pub owner: u16,
    pub seg: u16,
    pub flags: u16,
}
// SAFETY: repr(C), only integer fields, 64 bytes without padding (asserted below).
unsafe impl Pod for Row {}
const _: () = assert!(core::mem::size_of::<Row>() == 64);

#[derive(Default)]
pub struct TypeList {
    /// ordinals in insertion order (TOMB: deleted since the last seal)
    pub ords: Col<u32>,
    pub live: u32,
    /// change tick (redux/node-changes.ts typeTicks)
    pub tick: u32,
}

/// a node id: a canonical lowercase UUID as 16 bytes, else the utf8 bytes
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Key<'a> {
    Uuid([u8; 16]),
    Str(&'a [u8]),
}

/// hex digit values (lowercase only), 0xff: not a hex digit
static HEXV: [u8; 256] = {
    let mut t = [0xffu8; 256];
    let mut i = 0;
    while i < 10 {
        t[b'0' as usize + i] = i as u8;
        i += 1;
    }
    let mut i = 0;
    while i < 6 {
        t[b'a' as usize + i] = 10 + i as u8;
        i += 1;
    }
    t
};
/// where the 16 bytes of a canonical UUID start in its text
const UUID_AT: [usize; 16] = [0, 2, 4, 6, 9, 11, 14, 16, 19, 21, 24, 26, 28, 30, 32, 34];

/// 16 bytes of a canonical lowercase UUID (8-4-4-4-12), the format createNodeId returns
#[inline]
pub fn parse_uuid(s: &[u8]) -> Option<[u8; 16]> {
    if s.len() != 36 || s[8] != b'-' || s[13] != b'-' || s[18] != b'-' || s[23] != b'-' {
        return None;
    }
    let mut out = [0u8; 16];
    let mut bad = 0u8;
    for (j, &i) in UUID_AT.iter().enumerate() {
        let (h, l) = (HEXV[s[i] as usize], HEXV[s[i + 1] as usize]);
        bad |= h | l;
        out[j] = (h << 4) | (l & 15);
    }
    (bad & 0xf0 == 0).then_some(out)
}

const HEX: &[u8; 16] = b"0123456789abcdef";

/// two hex digits per byte value
static HEX2: [[u8; 2]; 256] = {
    let mut t = [[0u8; 2]; 256];
    let mut i = 0;
    while i < 256 {
        t[i] = [HEX[i >> 4], HEX[i & 15]];
        i += 1;
    }
    t
};

/// the canonical text of a binary UUID
#[inline]
pub fn format_uuid_text(u: &[u8; 16]) -> [u8; 36] {
    let mut t = [b'-'; 36];
    for (j, &i) in UUID_AT.iter().enumerate() {
        let [h, l] = HEX2[u[j] as usize];
        t[i] = h;
        t[i + 1] = l;
    }
    t
}

pub fn format_uuid(u: &[u8; 16], out: &mut Vec<u8>) {
    out.extend_from_slice(&format_uuid_text(u));
}

/// 16 bytes of a 32-char lowercase hex string (createContentDigest's md5)
pub fn parse_hex16(s: &[u8]) -> Option<[u8; 16]> {
    if s.len() != 32 {
        return None;
    }
    let mut out = [0u8; 16];
    let mut bad = 0u8;
    for i in 0..16 {
        let (h, l) = (HEXV[s[2 * i] as usize], HEXV[s[2 * i + 1] as usize]);
        bad |= h | l;
        out[i] = (h << 4) | (l & 15);
    }
    (bad & 0xf0 == 0).then_some(out)
}

pub fn key_of(text: &[u8]) -> Key<'_> {
    match parse_uuid(text) {
        Some(u) => Key::Uuid(u),
        None => Key::Str(text),
    }
}

#[inline]
fn key_hash(k: &Key) -> u64 {
    match k {
        Key::Uuid(u) => hash_uuid(u),
        Key::Str(s) => hash64(s, 0x5157),
    }
}

/// What `setNode` tells the index about a node.
#[derive(Clone, Copy, Debug, Default)]
pub struct Put<'a> {
    pub id: &'a [u8],
    pub ty: u16,
    pub owner: u16,
    /// internal.counter (0: none)
    pub counter: u32,
    pub loc: Option<(u16, u64, u32)>,
    /// parent id (None or empty: no parent, like `parentOf`)
    pub parent: Option<&'a [u8]>,
    /// contentDigest (None or empty: none, like `digestOf`)
    pub digest: Option<&'a [u8]>,
    pub node_digest: u64,
}

/// The node digest: the hash of the same text build/incremental.ts `nodeDigest` hashes with
/// SHA-1, `${contentDigest}|${parent ?? ""}|${children.join(",")}|${JSON.stringify(fields) ?? ""}`
/// (contentDigest undefined: "undefined", as the template literal writes it).
pub fn node_digest(
    tmp: &mut Vec<u8>,
    digest: Option<&[u8]>,
    parent: Option<&[u8]>,
    children: &[&[u8]],
    fields: Option<&[u8]>,
) -> u64 {
    tmp.clear();
    tmp.extend_from_slice(digest.unwrap_or(b"undefined"));
    tmp.push(b'|');
    tmp.extend_from_slice(parent.unwrap_or(b""));
    tmp.push(b'|');
    for (i, c) in children.iter().enumerate() {
        if i > 0 {
            tmp.push(b',');
        }
        tmp.extend_from_slice(c);
    }
    tmp.push(b'|');
    tmp.extend_from_slice(fields.unwrap_or(b""));
    hash64(tmp, 0x6e64)
}

#[derive(Default)]
pub struct NodeIndex {
    pub rows: Col<Row>,
    pub uuids: Col<[u8; 16]>,
    /// [arena off, len] of utf8 ids and digest strings
    pub strs: Col<[u32; 2]>,
    pub arena: Col<u8>,
    /// open addressing, linear probing: ordinal + 1 (0: empty); length is a power of two
    pub slots: Col<u32>,
    /// all live ordinals in insertion order (TOMB: deleted)
    pub order: Col<u32>,
    pub types: Vec<TypeList>,
    pub type_names: Vec<String>,
    pub owner_names: Vec<String>,
    /// the order of `getTypes()` (LogFileDataStore's byType Map key order): a type joins when it
    /// first gets a node and keeps its place when it is emptied; after a load it is rebuilt from
    /// the first live node of each type (as TS `restore` rebuilds byType from the ids). Not
    /// persisted.
    pub view: Vec<u16>,
    in_view: Vec<bool>,
    pub live: u32,
    /// TOMB entries in `order` and the type lists
    pub tombs: u32,
    /// node-changes.ts typeTick: one counter for all types
    pub tick: u32,
    /// the current `mark()` token
    pub gen: u32,
    /// generation of the last image (log frames name the image they continue)
    pub generation: u64,
    pub max_counter: u32,
    /// what the last persist covered: rows, order entries, type and owner names
    pub persisted_rows: u32,
    pub persisted_order: u32,
    pub persisted_types: u32,
    pub persisted_owners: u32,
    /// rows changed since the last persist
    pub dirty: u32,
    /// the loaded image the `Col::Img` views point into (declared last: dropped after them)
    pub(crate) image: Option<ImageBuf>,
}

impl NodeIndex {
    pub fn new() -> Self {
        NodeIndex { gen: 1, ..Default::default() }
    }

    // ---- names -----------------------------------------------------------------------------

    pub fn intern_type(&mut self, name: &str) -> u16 {
        if let Some(i) = self.type_names.iter().position(|n| n == name) {
            return i as u16;
        }
        assert!(self.type_names.len() < NO_TYPE as usize, "too many node types");
        self.type_names.push(name.to_owned());
        self.types.push(TypeList::default());
        (self.type_names.len() - 1) as u16
    }
    pub fn intern_owner(&mut self, name: &str) -> u16 {
        if let Some(i) = self.owner_names.iter().position(|n| n == name) {
            return i as u16;
        }
        assert!(self.owner_names.len() < NO_OWNER as usize, "too many owners");
        self.owner_names.push(name.to_owned());
        (self.owner_names.len() - 1) as u16
    }

    // ---- ids -------------------------------------------------------------------------------

    #[inline]
    fn row_key_eq(&self, ord: u32, k: &Key) -> bool {
        let r = &self.rows.as_slice()[ord as usize];
        match k {
            Key::Uuid(u) => r.flags & flag::ID_STR == 0 && self.uuids.as_slice()[r.id as usize] == *u,
            Key::Str(s) => r.flags & flag::ID_STR != 0 && self.str_bytes(r.id) == *s,
        }
    }

    #[inline]
    pub fn str_bytes(&self, i: u32) -> &[u8] {
        let [off, len] = self.strs.as_slice()[i as usize];
        &self.arena.as_slice()[off as usize..(off + len) as usize]
    }

    fn add_str(&mut self, s: &[u8]) -> u32 {
        let off = self.arena.len() as u32;
        self.arena.vec().extend_from_slice(s);
        self.strs.push([off, s.len() as u32]);
        (self.strs.len() - 1) as u32
    }

    /// the ordinal of an id
    #[inline]
    pub fn find(&self, k: &Key) -> Option<u32> {
        let slots = self.slots.as_slice();
        if slots.is_empty() {
            return None;
        }
        let mask = slots.len() - 1;
        let mut i = key_hash(k) as usize & mask;
        loop {
            let s = slots[i];
            if s == 0 {
                return None;
            }
            if self.row_key_eq(s - 1, k) {
                return Some(s - 1);
            }
            i = (i + 1) & mask;
        }
    }

    pub fn lookup(&self, id: &[u8]) -> Option<u32> {
        self.find(&key_of(id))
    }

    fn row_hash(&self, ord: u32) -> u64 {
        let r = &self.rows.as_slice()[ord as usize];
        if r.flags & flag::ID_STR != 0 {
            key_hash(&Key::Str(self.str_bytes(r.id)))
        } else {
            key_hash(&Key::Uuid(self.uuids.as_slice()[r.id as usize]))
        }
    }

    fn grow_slots(&mut self) {
        let cap = (self.slots.len() * 2).max(1024);
        let mut slots = vec![0u32; cap];
        let mask = cap - 1;
        for ord in 0..self.rows.len() as u32 {
            let mut i = self.row_hash(ord) as usize & mask;
            while slots[i] != 0 {
                i = (i + 1) & mask;
            }
            slots[i] = ord + 1;
        }
        self.slots = Col::Own(slots);
    }

    /// the ordinal of an id, a new placeholder row when it is unknown
    pub fn intern_id(&mut self, id: &[u8]) -> u32 {
        self.intern_key(key_of(id))
    }

    pub fn intern_key(&mut self, k: Key) -> u32 {
        if let Some(o) = self.find(&k) {
            return o;
        }
        if (self.rows.len() + 1) * 4 > self.slots.len() * 3 {
            self.grow_slots();
        }
        let ord = self.rows.len() as u32;
        let (idx, f) = match k {
            Key::Uuid(u) => {
                self.uuids.push(u);
                ((self.uuids.len() - 1) as u32, 0)
            }
            Key::Str(s) => (self.add_str(s), flag::ID_STR),
        };
        self.rows.push(Row {
            id: idx,
            parent: NONE,
            ty: NO_TYPE,
            owner: NO_OWNER,
            flags: flag::PLACEHOLDER | f,
            type_pos: TOMB,
            order_pos: TOMB,
            ..Default::default()
        });
        let slots = self.slots.vec();
        let mask = slots.len() - 1;
        let mut i = key_hash(&k) as usize & mask;
        while slots[i] != 0 {
            i = (i + 1) & mask;
        }
        slots[i] = ord + 1;
        ord
    }

    /// appends the id text of `ord` to `out`
    pub fn id_text(&self, ord: u32, out: &mut Vec<u8>) {
        let r = &self.rows.as_slice()[ord as usize];
        if r.flags & flag::ID_STR != 0 {
            out.extend_from_slice(self.str_bytes(r.id));
        } else {
            format_uuid(&self.uuids.as_slice()[r.id as usize], out);
        }
    }

    pub fn id_string(&self, ord: u32) -> String {
        let mut v = Vec::new();
        self.id_text(ord, &mut v);
        String::from_utf8(v).unwrap()
    }

    // ---- rows ------------------------------------------------------------------------------

    #[inline(always)]
    pub fn row(&self, ord: u32) -> &Row {
        &self.rows.as_slice()[ord as usize]
    }
    #[inline(always)]
    fn row_mut(&mut self, ord: u32) -> &mut Row {
        &mut self.rows.vec()[ord as usize]
    }
    #[inline(always)]
    pub fn is_live(&self, ord: u32) -> bool {
        self.row(ord).flags & flag::LIVE != 0
    }

    fn bump(&mut self, ty: u16) {
        if (ty as usize) < self.types.len() {
            self.tick += 1;
            self.types[ty as usize].tick = self.tick;
        }
    }

    fn mark_changed(&mut self, ord: u32) {
        let gen = self.gen;
        let r = self.row_mut(ord);
        let was_dirty = r.flags & flag::DIRTY != 0;
        r.flags |= flag::DIRTY;
        r.changed_gen = gen;
        if !was_dirty {
            self.dirty += 1;
        }
    }

    /// pushes a non-live row to the end of the insertion order and of its type's list
    fn append(&mut self, ord: u32, ty: u16) {
        if self.in_view.len() <= ty as usize {
            self.in_view.resize(ty as usize + 1, false);
        }
        if !self.in_view[ty as usize] {
            self.in_view[ty as usize] = true;
            self.view.push(ty);
        }
        let opos = self.order.len() as u32;
        self.order.push(ord);
        let list = &mut self.types[ty as usize];
        let tpos = list.ords.len() as u32;
        list.ords.push(ord);
        list.live += 1;
        self.live += 1;
        let r = self.row_mut(ord);
        r.ty = ty;
        r.order_pos = opos;
        r.type_pos = tpos;
        r.flags = (r.flags & !(flag::DELETED | flag::PLACEHOLDER)) | flag::LIVE | flag::APPENDED;
    }

    /// removes a live row from the insertion order and its type's list
    fn unlink(&mut self, ord: u32) {
        let r = *self.row(ord);
        self.order.set(r.order_pos as usize, TOMB);
        let list = &mut self.types[r.ty as usize];
        list.ords.set(r.type_pos as usize, TOMB);
        list.live -= 1;
        self.live -= 1;
        self.tombs += 2;
        let r = self.row_mut(ord);
        r.order_pos = TOMB;
        r.type_pos = TOMB;
        r.flags &= !(flag::LIVE | flag::APPENDED);
    }

    fn set_digest(&mut self, ord: u32, digest: Option<&[u8]>) {
        let d = digest.filter(|d| !d.is_empty());
        let cur = *self.row(ord);
        match d {
            None => {
                let r = self.row_mut(ord);
                r.flags &= !(flag::DIGEST_HEX | flag::DIGEST_STR);
                r.digest = [0; 16];
            }
            Some(d) => {
                if let Some(h) = parse_hex16(d) {
                    let r = self.row_mut(ord);
                    r.digest = h;
                    r.flags = (r.flags & !flag::DIGEST_STR) | flag::DIGEST_HEX;
                } else {
                    // (a new arena string only when it changed)
                    if cur.flags & flag::DIGEST_STR != 0 && self.digest_bytes(&cur) == Some(d) {
                        return;
                    }
                    let s = self.add_str(d);
                    let r = self.row_mut(ord);
                    r.digest = [0; 16];
                    r.digest[..4].copy_from_slice(&s.to_le_bytes());
                    r.flags = (r.flags & !flag::DIGEST_HEX) | flag::DIGEST_STR;
                }
            }
        }
    }

    /// the digest string's bytes (DIGEST_STR rows)
    fn digest_bytes(&self, r: &Row) -> Option<&[u8]> {
        if r.flags & flag::DIGEST_STR == 0 {
            return None;
        }
        Some(self.str_bytes(u32::from_le_bytes(r.digest[..4].try_into().unwrap())))
    }

    /// the contentDigest text (None: no digest)
    pub fn digest_text(&self, ord: u32, out: &mut Vec<u8>) -> bool {
        let r = *self.row(ord);
        if r.flags & flag::DIGEST_HEX != 0 {
            for b in r.digest {
                out.push(HEX[(b >> 4) as usize]);
                out.push(HEX[(b & 15) as usize]);
            }
            true
        } else if let Some(s) = self.digest_bytes(&r) {
            out.extend_from_slice(s);
            true
        } else {
            false
        }
    }

    /// the stored digest is `digest` (None/empty: no digest)
    pub fn digest_eq(&self, ord: u32, digest: Option<&[u8]>) -> bool {
        let r = self.row(ord);
        match digest.filter(|d| !d.is_empty()) {
            None => r.flags & (flag::DIGEST_HEX | flag::DIGEST_STR) == 0,
            Some(d) => match parse_hex16(d) {
                Some(h) => r.flags & flag::DIGEST_HEX != 0 && r.digest == h,
                None => self.digest_bytes(r) == Some(d),
            },
        }
    }

    /// setNode: creates or updates a node (a retyped node moves to the end of the insertion order,
    /// like a delete and create). Returns its ordinal.
    pub fn put(&mut self, p: &Put) -> u32 {
        let ord = self.intern_id(p.id);
        let r = *self.row(ord);
        if r.flags & flag::LIVE != 0 && r.ty != p.ty {
            self.delete_ord(ord);
        }
        let parent = match p.parent {
            Some(id) if !id.is_empty() => self.intern_id(id),
            _ => NONE,
        };
        if !self.is_live(ord) {
            self.append(ord, p.ty);
        }
        self.set_digest(ord, p.digest);
        let r = self.row_mut(ord);
        r.parent = parent;
        r.owner = p.owner;
        r.node_digest = p.node_digest;
        r.flags |= flag::TOUCHED;
        match p.loc {
            Some((seg, off, len)) => {
                r.seg = seg;
                r.off = off;
                r.len = len;
                r.flags |= flag::HAS_LOC;
            }
            None => r.flags &= !flag::HAS_LOC,
        }
        if p.counter > self.max_counter {
            self.max_counter = p.counter;
        }
        self.mark_changed(ord);
        self.bump(p.ty);
        ord
    }

    /// the record location of a written node (after a flush)
    pub fn set_location(&mut self, ord: u32, seg: u16, off: u64, len: u32) {
        let r = self.row_mut(ord);
        r.seg = seg;
        r.off = off;
        r.len = len;
        r.flags |= flag::HAS_LOC;
        // (a location change is persisted, it is not a node change for queries)
        let was = r.flags & flag::DIRTY != 0;
        r.flags |= flag::DIRTY;
        if !was {
            self.dirty += 1;
        }
    }

    /// deleteNode; false when the node does not exist
    pub fn delete_ord(&mut self, ord: u32) -> bool {
        if !self.is_live(ord) {
            return false;
        }
        let ty = self.row(ord).ty;
        self.unlink(ord);
        let r = self.row_mut(ord);
        r.flags = (r.flags & !(flag::TOUCHED | flag::HAS_LOC)) | flag::DELETED;
        self.mark_changed(ord);
        self.bump(ty);
        true
    }

    pub fn delete(&mut self, id: &[u8]) -> bool {
        match self.lookup(id) {
            Some(o) => self.delete_ord(o),
            None => false,
        }
    }

    /// TOUCH_NODE / the digest check of createNode: true when the node exists with this digest
    /// (`digest` None: just exists). Sets `touched` on a match when `touch`.
    pub fn touch(&mut self, id: &[u8], digest: Option<&[u8]>, any_digest: bool, touch: bool) -> bool {
        let Some(ord) = self.lookup(id) else { return false };
        if !self.is_live(ord) {
            return false;
        }
        let same = any_digest || self.digest_eq(ord, digest);
        if same && touch && self.row(ord).flags & flag::TOUCHED == 0 {
            self.row_mut(ord).flags |= flag::TOUCHED;
        }
        same
    }

    /// a new token for `changed_since` (changes from now on carry it)
    pub fn mark(&mut self) -> u32 {
        self.gen += 1;
        self.gen
    }

    /// rows changed (or deleted) since `mark()` returned `token`
    pub fn changed_since(&self, token: u32) -> impl Iterator<Item = (u32, &Row)> + '_ {
        self.rows
            .as_slice()
            .iter()
            .enumerate()
            .filter(move |(_, r)| r.changed_gen >= token && r.changed_gen != 0)
            .map(|(i, r)| (i as u32, r))
    }

    /// live ordinals of a type in insertion order
    pub fn type_ordinals(&self, ty: u16) -> impl Iterator<Item = u32> + '_ {
        self.types
            .get(ty as usize)
            .map(|l| l.ords.as_slice())
            .unwrap_or(&[])
            .iter()
            .copied()
            .filter(|&o| o != TOMB)
    }

    /// all live ordinals in insertion order
    pub fn ordinals(&self) -> impl Iterator<Item = u32> + '_ {
        self.order.as_slice().iter().copied().filter(|&o| o != TOMB)
    }

    pub fn type_of(&self, ord: u32) -> Option<u16> {
        self.is_live(ord).then(|| self.row(ord).ty)
    }
    /// parent ordinal of a live node (Some(NONE): no parent)
    pub fn parent_of(&self, ord: u32) -> Option<u32> {
        self.is_live(ord).then(|| self.row(ord).parent)
    }

    /// bootstrap.ts rootIdOf: follows parents while the parent is a node and not seen before
    pub fn root_of(&self, ord: u32) -> u32 {
        let rows = self.rows.as_slice();
        let mut seen: [u32; 16] = [NONE; 16];
        let mut more: Vec<u32> = Vec::new();
        let mut n = 0usize;
        let mut cur = ord;
        loop {
            if n < 16 {
                seen[n] = cur;
            } else {
                more.push(cur);
            }
            n += 1;
            let p = rows[cur as usize].parent;
            if p == NONE
                || rows[p as usize].flags & flag::LIVE == 0
                || seen[..n.min(16)].contains(&p)
                || more.contains(&p)
            {
                return cur;
            }
            cur = p;
        }
    }

    /// deleteStaleNodes (bootstrap.ts:216-238, the typed-store path): the live nodes, by type in
    /// type order and then in insertion order, whose root is not touched and neither they nor
    /// their root are owned by a stateful plugin (`stateful[owner]`). `skip`: SitePage's type.
    pub fn stale(&self, stateful: &[bool], skip: u16) -> Vec<u32> {
        let rows = self.rows.as_slice();
        let is_stateful = |o: u32| {
            let ow = rows[o as usize].owner;
            ow != NO_OWNER && stateful.get(ow as usize).copied().unwrap_or(false)
        };
        let mut out = Vec::new();
        for &ty in &self.view {
            let list = &self.types[ty as usize];
            if ty == skip || list.live == 0 {
                continue;
            }
            for &ord in list.ords.as_slice() {
                if ord == TOMB {
                    continue;
                }
                let root = self.root_of(ord);
                if rows[root as usize].flags & flag::TOUCHED != 0 {
                    continue;
                }
                if is_stateful(ord) || (root != ord && is_stateful(root)) {
                    continue;
                }
                out.push(ord);
            }
        }
        out
    }

    /// `view` after a load: the types with live nodes, by the insertion position of their first
    /// live node (what TS `restore` gets from iterating the snapshot's ids)
    pub(crate) fn rebuild_view(&mut self) {
        let rows = self.rows.as_slice();
        let mut firsts: Vec<(u32, u16)> = Vec::new();
        for (t, list) in self.types.iter().enumerate() {
            if list.live == 0 {
                continue;
            }
            if let Some(&o) = list.ords.as_slice().iter().find(|&&o| o != TOMB) {
                firsts.push((rows[o as usize].order_pos, t as u16));
            }
        }
        firsts.sort_unstable();
        self.in_view = vec![false; self.types.len()];
        self.view = firsts.iter().map(|&(_, t)| t).collect();
        for &t in &self.view {
            self.in_view[t as usize] = true;
        }
    }

    /// clears `touched` of all nodes (a new run)
    pub fn clear_touched(&mut self) {
        if self.rows.as_slice().iter().any(|r| r.flags & flag::TOUCHED != 0) {
            for r in self.rows.vec() {
                r.flags &= !flag::TOUCHED;
            }
        }
    }

    /// drops the TOMB entries of the insertion order and the type lists (positions change)
    pub fn seal(&mut self) {
        if self.tombs == 0 {
            return;
        }
        let order: Vec<u32> = self.ordinals().collect();
        for (i, &o) in order.iter().enumerate() {
            self.rows.vec()[o as usize].order_pos = i as u32;
        }
        self.order = Col::Own(order);
        for t in 0..self.types.len() {
            if self.types[t].ords.as_slice().contains(&TOMB) {
                let ords: Vec<u32> = self.types[t].ords.as_slice().iter().copied().filter(|&o| o != TOMB).collect();
                let rows = self.rows.vec();
                for (i, &o) in ords.iter().enumerate() {
                    rows[o as usize].type_pos = i as u32;
                }
                self.types[t].ords = Col::Own(ords);
            }
        }
        self.tombs = 0;
    }

    // ---- replay (log frames: restores state, records no change) ------------------------------

    pub(crate) fn unlink_raw(&mut self, ord: u32) {
        self.unlink(ord)
    }
    pub(crate) fn append_raw(&mut self, ord: u32, ty: u16) {
        self.append(ord, ty);
        self.row_mut(ord).flags &= !flag::APPENDED;
    }
    pub(crate) fn replay_set_deleted(&mut self, ord: u32) {
        let r = self.row_mut(ord);
        if r.flags & flag::PLACEHOLDER == 0 {
            r.flags = (r.flags & !(flag::TOUCHED | flag::HAS_LOC)) | flag::DELETED;
        }
    }
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn replay_state(
        &mut self,
        ord: u32,
        flags: u16,
        owner: u16,
        parent: u32,
        len: u32,
        seg: u16,
        off: u64,
        node_digest: u64,
        payload: [u8; 16],
        digest_str: Option<Vec<u8>>,
    ) {
        if let Some(d) = digest_str {
            self.set_digest(ord, Some(&d));
        }
        let r = self.row_mut(ord);
        r.flags = (r.flags & !flag::PERSISTED) | (flags & flag::PERSISTED);
        if flags & flag::DIGEST_HEX != 0 {
            r.digest = payload;
        } else if flags & flag::DIGEST_STR == 0 {
            r.digest = [0; 16];
        }
        r.owner = owner;
        r.parent = parent;
        r.len = len;
        r.seg = seg;
        r.off = off;
        r.node_digest = node_digest;
    }

    /// bytes this index holds: owned columns plus the loaded image
    pub fn heap_bytes(&self) -> usize {
        self.rows.owned_bytes()
            + self.uuids.owned_bytes()
            + self.strs.owned_bytes()
            + self.arena.owned_bytes()
            + self.slots.owned_bytes()
            + self.order.owned_bytes()
            + self.types.iter().map(|t| t.ords.owned_bytes()).sum::<usize>()
            + self.image.as_ref().map_or(0, |i| i.len())
    }
}
