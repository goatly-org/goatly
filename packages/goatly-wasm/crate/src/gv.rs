//! GV: the value encoding between JS and the engine (both directions; `src/gv.ts` is the JS
//! side). Lengths and counts are u32 little endian.
//!
//! | tag | value |
//! |---|---|
//! | 0 / 1 / 2 / 3 | undefined / null / false / true |
//! | 4 + f64 | number |
//! | 5 + i32 | number (an integer) |
//! | 6 + len + bytes | string (WTF-8) |
//! | 7 + n + items | array |
//! | 8 + n + (key string, value) × n | plain object (keys in JS order) |
//! | 9 + f64 | Date (its time value) |
//! | 10 + u32 | a JS value by handle |
//! | 11 + string | a node by id (engine → JS) |
//! | 12 + string + n + (string key \| i32 index) × n | a value inside a node: the node, then the path (engine → JS) |
//! | 13 + u32 | a pending promise by handle (JS → engine) |
//! | 14 + u32 | an Error by handle (JS → engine) |
//! | 15 + string | JSON text (a serialized custom scalar, JS → engine) |
//! | 16 | no value (JSON.stringify writes nothing: the key is left out) |
//! | 17 + string | a BigInt (its decimal digits) |
//! | 18 | a large field of a node left out (loaded with all nodes of a type, JS → engine) |
//! | 19 + string + len + bytes | a node by id, as the datastore encodes it (msgpackr, `msgpackr.rs`; JS → engine) |
//! | 20 + value | the shared record structures of the raw nodes that follow (JS → engine) |

use crate::fx::Map as HashMap;
use crate::val::{Handle, Obj, Str, Val};
use std::rc::Rc;

pub const UNDEF: u8 = 0;
pub const NULL: u8 = 1;
pub const FALSE: u8 = 2;
pub const TRUE: u8 = 3;
pub const F64: u8 = 4;
pub const I32: u8 = 5;
pub const STR: u8 = 6;
pub const LIST: u8 = 7;
pub const OBJ: u8 = 8;
pub const DATE: u8 = 9;
pub const HANDLE: u8 = 10;
pub const NODE: u8 = 11;
pub const SUB: u8 = 12;
pub const PROMISE: u8 = 13;
pub const ERROR: u8 = 14;
pub const JSON: u8 = 15;
pub const OMIT: u8 = 16;
pub const BIGINT: u8 = 17;
pub const COLD: u8 = 18;
pub const RAW: u8 = 19;
pub const STRUCTS: u8 = 20;

#[derive(Debug)]
pub struct Bad;

pub struct Reader<'a> {
    pub b: &'a [u8],
    pub p: usize,
}

impl<'a> Reader<'a> {
    pub fn new(b: &'a [u8]) -> Self {
        Reader { b, p: 0 }
    }
    pub fn done(&self) -> bool {
        self.p >= self.b.len()
    }
    pub fn u8(&mut self) -> Result<u8, Bad> {
        let v = *self.b.get(self.p).ok_or(Bad)?;
        self.p += 1;
        Ok(v)
    }
    pub fn u32(&mut self) -> Result<u32, Bad> {
        let s = self.b.get(self.p..self.p + 4).ok_or(Bad)?;
        self.p += 4;
        Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }
    pub fn f64(&mut self) -> Result<f64, Bad> {
        let s = self.b.get(self.p..self.p + 8).ok_or(Bad)?;
        self.p += 8;
        let mut a = [0u8; 8];
        a.copy_from_slice(s);
        Ok(f64::from_le_bytes(a))
    }
    pub fn bytes(&mut self) -> Result<&'a [u8], Bad> {
        let n = self.u32()? as usize;
        let s = self.b.get(self.p..self.p + n).ok_or(Bad)?;
        self.p += n;
        Ok(s)
    }
    /// a string value (tag included)
    pub fn string(&mut self) -> Result<&'a [u8], Bad> {
        if self.u8()? != STR {
            return Err(Bad);
        }
        self.bytes()
    }

    /// The next value. Strings are interned through `intern` (node keys repeat).
    pub fn val(&mut self, intern: &mut Interner) -> Result<Val, Bad> {
        Ok(match self.u8()? {
            UNDEF | OMIT => Val::Undef,
            NULL => Val::Null,
            FALSE => Val::Bool(false),
            TRUE => Val::Bool(true),
            F64 => Val::Num(self.f64()?),
            I32 => Val::Num(self.u32()? as i32 as f64),
            STR => Val::Str(Rc::from(self.bytes()?)),
            LIST => {
                let n = self.u32()? as usize;
                let mut v = Vec::with_capacity(n.min(1 << 16));
                for _ in 0..n {
                    v.push(self.val(intern)?);
                }
                Val::List(v.into())
            }
            OBJ => {
                let n = self.u32()? as usize;
                let mut o = Obj {
                    keys: Vec::with_capacity(n.min(1 << 12)),
                    vals: Vec::with_capacity(n.min(1 << 12)),
                };
                for _ in 0..n {
                    let k = self.string()?;
                    o.keys.push(intern.get(k));
                    o.vals.push(self.val(intern)?);
                }
                Val::Obj(Rc::new(o))
            }
            DATE => Val::Date(self.f64()?),
            BIGINT => Val::BigInt(Rc::from(self.bytes()?)),
            COLD => Val::Cold,
            HANDLE => Val::Js(Rc::new(Handle(self.u32()?))),
            PROMISE => Val::Promise(self.u32()?),
            ERROR => Val::Error(Rc::new(Handle(self.u32()?))),
            _ => return Err(Bad),
        })
    }
}

thread_local! {
    /// object keys and field names: one allocation per name, so lookups compare pointers first
    static KEYS: std::cell::RefCell<HashMap<Str, ()>> = std::cell::RefCell::new(HashMap::default());
}

/// the shared allocation of a key (`Obj::get` finds it by its address)
pub fn intern(k: &[u8]) -> Str {
    KEYS.with(|m| {
        let mut m = m.borrow_mut();
        if let Some((s, _)) = m.get_key_value(k) {
            return s.clone();
        }
        // (a bound: keys of other names are still found, by their bytes)
        if m.len() > 200_000 {
            m.clear();
        }
        let s: Str = Rc::from(k);
        m.insert(s.clone(), ());
        s
    })
}

/// interns object keys (see `intern`)
#[derive(Default)]
pub struct Interner;

impl Interner {
    pub fn get(&mut self, k: &[u8]) -> Str {
        intern(k)
    }
}

#[derive(Default)]
pub struct Writer {
    pub b: Vec<u8>,
}

impl Writer {
    pub fn new() -> Self {
        Writer { b: Vec::new() }
    }
    pub fn tag(&mut self, t: u8) -> &mut Self {
        self.b.push(t);
        self
    }
    pub fn u32(&mut self, v: u32) -> &mut Self {
        self.b.extend_from_slice(&v.to_le_bytes());
        self
    }
    pub fn f64(&mut self, v: f64) -> &mut Self {
        self.b.extend_from_slice(&v.to_le_bytes());
        self
    }
    pub fn num(&mut self, v: f64) -> &mut Self {
        if v.fract() == 0.0 && v.abs() < 2147483648.0 && !(v == 0.0 && v.is_sign_negative()) {
            self.tag(I32).u32(v as i32 as u32)
        } else {
            self.tag(F64).f64(v)
        }
    }
    pub fn str(&mut self, s: &[u8]) -> &mut Self {
        self.tag(STR).u32(s.len() as u32);
        self.b.extend_from_slice(s);
        self
    }
    pub fn list(&mut self, n: usize) -> &mut Self {
        self.tag(LIST).u32(n as u32)
    }
    pub fn obj(&mut self, n: usize) -> &mut Self {
        self.tag(OBJ).u32(n as u32)
    }
    pub fn bool(&mut self, v: bool) -> &mut Self {
        self.tag(if v { TRUE } else { FALSE })
    }

    /// a value as JS should see it: nodes by id, the rest as data
    pub fn val(&mut self, v: &Val) {
        match v {
            Val::Undef => {
                self.tag(UNDEF);
            }
            Val::Null => {
                self.tag(NULL);
            }
            Val::Bool(b) => {
                self.bool(*b);
            }
            Val::Num(x) => {
                self.num(*x);
            }
            Val::Str(s) => {
                self.str(s);
            }
            Val::Date(t) => {
                self.tag(DATE).f64(*t);
            }
            Val::BigInt(d) => {
                self.tag(BIGINT).u32(d.len() as u32);
                self.b.extend_from_slice(d);
            }
            Val::List(items) => {
                self.list(items.len());
                for i in items.iter() {
                    self.val(i);
                }
            }
            Val::Obj(o) => {
                self.obj(o.keys.len());
                for (k, v) in o.keys.iter().zip(o.vals.iter()) {
                    self.str(k);
                    self.val(v);
                }
            }
            Val::Node(n) => {
                self.tag(NODE).str(&n.id);
            }
            Val::Conn(c) => {
                let mut keys: Vec<&[u8]> = vec![b"totalCount", b"edges", b"nodes", b"pageInfo"];
                if c.group.is_some() {
                    keys.push(b"field");
                    keys.push(b"fieldValue");
                }
                self.obj(keys.len());
                for k in keys {
                    self.str(k);
                    self.val(&crate::val::conn_get(c, k));
                }
            }
            Val::Js(h) | Val::Error(h) => {
                self.tag(HANDLE).u32(h.0);
            }
            Val::Promise(p) => {
                self.tag(HANDLE).u32(*p);
            }
            Val::Cold => {
                self.tag(UNDEF);
            }
        }
    }
}
