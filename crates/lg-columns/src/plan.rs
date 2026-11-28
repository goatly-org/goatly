//! Query plans: the binary form the JS shim compiles a (resolver-free, non-regex/glob) filter and
//! normalized sort into. A filter is an AND of leaves on absolute paths: query-engine.ts
//! compileFilter's nested objects (`sub(v ?? EMPTY)`) are exactly that as long as no row has an
//! array (or a string) on the way, which the columns check (F_THROUGH / F_STR_PARENT).
//!
//! ```text
//! plan    := u32 typeIdx, u8 firstOnly, u8 sortCount, sort*, u8 leafCount, leaf*
//! sort    := path, u8 desc
//! leaf    := path, u8 opCount, op*
//! op      := u8 code (EQ NE IN NIN GT GTE LT LTE), operand | u16 count, operand*  (IN/NIN)
//! operand := u8 kind (NULL FALSE TRUE NUM STR), f64 Number(value), [u32 len, utf8] (STR)
//! path    := u8 segCount, (u16 len, utf8)*
//! ```

pub const OP_EQ: u8 = 0;
pub const OP_NE: u8 = 1;
pub const OP_IN: u8 = 2;
pub const OP_NIN: u8 = 3;
pub const OP_GT: u8 = 4;
pub const OP_GTE: u8 = 5;
pub const OP_LT: u8 = 6;
pub const OP_LTE: u8 = 7;

pub const K_NULL: u8 = 0;
pub const K_FALSE: u8 = 1;
pub const K_TRUE: u8 = 2;
pub const K_NUM: u8 = 3;
pub const K_STR: u8 = 4;

pub type Path = Vec<Vec<u8>>;

#[derive(Clone, Debug)]
pub struct Operand {
    pub kind: u8,
    /// `Number(value)` (JS ToNumber: null → 0, booleans → 0/1, strings → StringToNumber)
    pub num: f64,
    pub s: Vec<u8>,
}

#[derive(Clone, Debug)]
pub struct Op {
    pub code: u8,
    pub operands: Vec<Operand>,
}

#[derive(Clone, Debug)]
pub struct Leaf {
    pub path: Path,
    pub ops: Vec<Op>,
}

#[derive(Clone, Debug)]
pub struct PlanSpec {
    pub type_idx: u32,
    pub first_only: bool,
    pub sorts: Vec<(Path, bool)>,
    pub leaves: Vec<Leaf>,
}

struct Rd<'a> {
    b: &'a [u8],
    p: usize,
}

impl<'a> Rd<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let s = self.b.get(self.p..self.p + n)?;
        self.p += n;
        Some(s)
    }
    fn u8(&mut self) -> Option<u8> {
        Some(self.take(1)?[0])
    }
    fn u16(&mut self) -> Option<u16> {
        Some(u16::from_le_bytes(self.take(2)?.try_into().ok()?))
    }
    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }
    fn f64(&mut self) -> Option<f64> {
        Some(f64::from_le_bytes(self.take(8)?.try_into().ok()?))
    }
    pub fn path(&mut self) -> Option<Path> {
        let n = self.u8()?;
        let mut out = Vec::with_capacity(n as usize);
        for _ in 0..n {
            let len = self.u16()? as usize;
            out.push(self.take(len)?.to_vec());
        }
        if out.is_empty() {
            return None;
        }
        Some(out)
    }
    fn operand(&mut self) -> Option<Operand> {
        let kind = self.u8()?;
        let num = self.f64()?;
        let s = if kind == K_STR {
            let len = self.u32()? as usize;
            self.take(len)?.to_vec()
        } else {
            Vec::new()
        };
        if kind > K_STR {
            return None;
        }
        Some(Operand { kind, num, s })
    }
}

pub fn parse_path(b: &[u8]) -> Option<Path> {
    Rd { b, p: 0 }.path()
}

pub fn parse(b: &[u8]) -> Option<PlanSpec> {
    let mut r = Rd { b, p: 0 };
    let type_idx = r.u32()?;
    let first_only = r.u8()? != 0;
    let ns = r.u8()?;
    let mut sorts = Vec::new();
    for _ in 0..ns {
        let path = r.path()?;
        let desc = r.u8()? != 0;
        sorts.push((path, desc));
    }
    let nl = r.u8()?;
    let mut leaves = Vec::new();
    for _ in 0..nl {
        let path = r.path()?;
        let nops = r.u8()?;
        let mut ops = Vec::new();
        for _ in 0..nops {
            let code = r.u8()?;
            let operands = if code == OP_IN || code == OP_NIN {
                let n = r.u16()?;
                (0..n).map(|_| r.operand()).collect::<Option<Vec<_>>>()?
            } else if code <= OP_LTE {
                vec![r.operand()?]
            } else {
                return None;
            };
            ops.push(Op { code, operands });
        }
        leaves.push(Leaf { path, ops });
    }
    Some(PlanSpec { type_idx, first_only, sorts, leaves })
}

/// (tests) the binary form of a plan
pub fn encode(spec: &PlanSpec) -> Vec<u8> {
    let mut o = Vec::new();
    let path = |o: &mut Vec<u8>, p: &Path| {
        o.push(p.len() as u8);
        for s in p {
            o.extend_from_slice(&(s.len() as u16).to_le_bytes());
            o.extend_from_slice(s);
        }
    };
    let operand = |o: &mut Vec<u8>, x: &Operand| {
        o.push(x.kind);
        o.extend_from_slice(&x.num.to_le_bytes());
        if x.kind == K_STR {
            o.extend_from_slice(&(x.s.len() as u32).to_le_bytes());
            o.extend_from_slice(&x.s);
        }
    };
    o.extend_from_slice(&spec.type_idx.to_le_bytes());
    o.push(spec.first_only as u8);
    o.push(spec.sorts.len() as u8);
    for (p, d) in &spec.sorts {
        path(&mut o, p);
        o.push(*d as u8);
    }
    o.push(spec.leaves.len() as u8);
    for l in &spec.leaves {
        path(&mut o, &l.path);
        o.push(l.ops.len() as u8);
        for op in &l.ops {
            o.push(op.code);
            if op.code == OP_IN || op.code == OP_NIN {
                o.extend_from_slice(&(op.operands.len() as u16).to_le_bytes());
            }
            for x in &op.operands {
                operand(&mut o, x);
            }
        }
    }
    o
}
