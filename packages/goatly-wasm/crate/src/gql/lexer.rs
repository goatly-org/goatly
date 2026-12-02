//! graphql-js' lexer (`language/lexer.js`, `blockString.js`'s dedentBlockStringLines).
//!
//! The source is WTF-8 bytes (a JS string); positions are UTF-16 offsets, as in graphql-js: the
//! lexer walks the bytes and counts code units alongside (a 4-byte sequence is 2 units). Where
//! graphql-js reads a UTF-16 code unit (`charCodeAt`), a supplementary code point is seen as its
//! surrogate pair and a lone surrogate (3 bytes in WTF-8) as itself.
use super::ast::Loc;
use super::Error;
use crate::val::Str;
use std::rc::Rc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenKind {
    Sof,
    Eof,
    Bang,
    Dollar,
    Amp,
    ParenL,
    ParenR,
    Dot,
    Spread,
    Colon,
    Equals,
    At,
    BracketL,
    BracketR,
    BraceL,
    Pipe,
    BraceR,
    Name,
    Int,
    Float,
    String,
    BlockString,
    Comment,
}

impl TokenKind {
    /// graphql-js' TokenKind value
    pub fn as_str(self) -> &'static str {
        use TokenKind::*;
        match self {
            Sof => "<SOF>",
            Eof => "<EOF>",
            Bang => "!",
            Dollar => "$",
            Amp => "&",
            ParenL => "(",
            ParenR => ")",
            Dot => ".",
            Spread => "...",
            Colon => ":",
            Equals => "=",
            At => "@",
            BracketL => "[",
            BracketR => "]",
            BraceL => "{",
            Pipe => "|",
            BraceR => "}",
            Name => "Name",
            Int => "Int",
            Float => "Float",
            String => "String",
            BlockString => "BlockString",
            Comment => "Comment",
        }
    }
    /// graphql-js' isPunctuatorTokenKind
    pub fn is_punctuator(self) -> bool {
        use TokenKind::*;
        matches!(
            self,
            Bang | Dollar
                | Amp
                | ParenL
                | ParenR
                | Dot
                | Spread
                | Colon
                | Equals
                | At
                | BracketL
                | BracketR
                | BraceL
                | Pipe
                | BraceR
        )
    }
    /// graphql-js' getTokenKindDesc
    pub fn desc(self) -> String {
        if self.is_punctuator() {
            format!("\"{}\"", self.as_str())
        } else {
            self.as_str().to_string()
        }
    }
}

#[derive(Clone, Debug)]
pub struct Token {
    pub kind: TokenKind,
    /// UTF-16 offsets
    pub start: u32,
    pub end: u32,
    /// byte offset of the end
    pub bend: usize,
    /// names, numbers, strings (processed): their value
    pub value: Option<Str>,
}

impl Token {
    /// graphql-js' getTokenDesc
    pub fn desc(&self) -> String {
        match &self.value {
            Some(v) => format!("{} \"{}\"", self.kind.desc(), wtf8_lossy(v)),
            None => self.kind.desc(),
        }
    }
    pub fn sof() -> Token {
        Token {
            kind: TokenKind::Sof,
            start: 0,
            end: 0,
            bend: 0,
            value: None,
        }
    }
}

/// WTF-8 → String, a lone surrogate becoming U+FFFD (a Rust String can't hold one)
pub fn wtf8_lossy(b: &[u8]) -> String {
    match std::str::from_utf8(b) {
        Ok(s) => s.to_string(),
        Err(_) => {
            let mut out = String::with_capacity(b.len());
            let mut p = 0;
            while p < b.len() {
                let (c, n, _) = cp_at(b, p);
                out.push(char::from_u32(c).unwrap_or('\u{FFFD}'));
                p += n;
            }
            out
        }
    }
}

/// the number of UTF-16 code units of WTF-8 bytes
pub fn utf16_len(b: &[u8]) -> usize {
    let mut n = 0;
    for &c in b {
        if c & 0xC0 != 0x80 {
            n += if c >= 0xF0 { 2 } else { 1 };
        }
    }
    n
}

/// The code point at byte `p` (< len): (code, bytes, UTF-16 units). A supplementary code point
/// (4 bytes, or a lead and a trail surrogate of 3 bytes each) is 2 units; a lone surrogate is
/// itself (1 unit); an invalid byte is U+FFFD.
pub fn cp_at(b: &[u8], p: usize) -> (u32, usize, u32) {
    let c = b[p] as u32;
    let cont = |i: usize| -> Option<u32> {
        match b.get(p + i) {
            Some(&x) if x & 0xC0 == 0x80 => Some((x & 0x3F) as u32),
            _ => None,
        }
    };
    if c < 0x80 {
        (c, 1, 1)
    } else if c & 0xE0 == 0xC0 {
        match cont(1) {
            Some(c1) => (((c & 0x1F) << 6) | c1, 2, 1),
            None => (0xFFFD, 1, 1),
        }
    } else if c & 0xF0 == 0xE0 {
        match (cont(1), cont(2)) {
            (Some(c1), Some(c2)) => {
                let cp = ((c & 0x0F) << 12) | (c1 << 6) | c2;
                if (0xD800..0xDC00).contains(&cp) && p + 5 < b.len() && b[p + 3] == 0xED {
                    // a lead surrogate followed by a trail surrogate: a pair
                    let (t, _, _) = cp_at(b, p + 3);
                    if (0xDC00..0xE000).contains(&t) {
                        return (0x10000 + ((cp - 0xD800) << 10) + (t - 0xDC00), 6, 2);
                    }
                }
                (cp, 3, 1)
            }
            _ => (0xFFFD, 1, 1),
        }
    } else if c & 0xF8 == 0xF0 {
        match (cont(1), cont(2), cont(3)) {
            (Some(c1), Some(c2), Some(c3)) => {
                (((c & 0x07) << 18) | (c1 << 12) | (c2 << 6) | c3, 4, 2)
            }
            _ => (0xFFFD, 1, 1),
        }
    } else {
        (0xFFFD, 1, 1)
    }
}

pub fn push_cp(out: &mut Vec<u8>, cp: u32) {
    if cp < 0x80 {
        out.push(cp as u8);
    } else if cp < 0x800 {
        out.push(0xC0 | (cp >> 6) as u8);
        out.push(0x80 | (cp & 0x3F) as u8);
    } else if cp < 0x10000 {
        out.push(0xE0 | (cp >> 12) as u8);
        out.push(0x80 | ((cp >> 6) & 0x3F) as u8);
        out.push(0x80 | (cp & 0x3F) as u8);
    } else {
        out.push(0xF0 | (cp >> 18) as u8);
        out.push(0x80 | ((cp >> 12) & 0x3F) as u8);
        out.push(0x80 | ((cp >> 6) & 0x3F) as u8);
        out.push(0x80 | (cp & 0x3F) as u8);
    }
}

fn is_scalar(c: u32) -> bool {
    c <= 0xD7FF || (0xE000..=0x10FFFF).contains(&c)
}
fn is_digit(c: u32) -> bool {
    (0x30..=0x39).contains(&c)
}
fn is_name_start(c: u32) -> bool {
    (0x61..=0x7A).contains(&c) || (0x41..=0x5A).contains(&c) || c == 0x5F
}
fn is_name_continue(c: u32) -> bool {
    is_name_start(c) || is_digit(c)
}
fn is_white_space(c: u8) -> bool {
    c == b'\t' || c == b' '
}
fn hex(c: u32) -> i32 {
    match c {
        0x30..=0x39 => c as i32 - 0x30,
        0x41..=0x46 => c as i32 - 0x37,
        0x61..=0x66 => c as i32 - 0x57,
        _ => -1,
    }
}

/// a syntax error at a UTF-16 offset
#[cold]
#[inline(never)]
pub fn syntax_error(at: u32, description: &str) -> Error {
    Error::new(
        format!("Syntax Error: {description}"),
        vec![Loc::position(at)],
    )
}

pub struct Lexer<'a> {
    pub src: &'a [u8],
}

/// a position: byte offset and UTF-16 offset
#[derive(Clone, Copy)]
struct Pos {
    b: usize,
    u: u32,
}

impl<'a> Lexer<'a> {
    pub fn new(src: &'a [u8]) -> Self {
        Lexer { src }
    }

    /// the byte (ASCII; 0x80 for any non-ASCII byte), or None at the end: what graphql-js'
    /// checks of `charCodeAt` against ASCII codes see
    fn at(&self, b: usize) -> Option<u32> {
        self.src.get(b).map(|&c| c as u32)
    }

    /// graphql-js' printCodePointAt
    fn print_code_point_at(&self, p: Pos) -> String {
        if p.b >= self.src.len() {
            return "<EOF>".to_string();
        }
        let (code, _, _) = cp_at(self.src, p.b);
        if (0x20..=0x7E).contains(&code) {
            let c = code as u8 as char;
            return if c == '"' {
                "'\"'".to_string()
            } else {
                format!("\"{c}\"")
            };
        }
        format!("U+{code:04X}")
    }

    /// graphql-js' `body.slice(p, p + units)` (a pair cut in half leaves a lone surrogate:
    /// U+FFFD here)
    fn slice_units(&self, p: Pos, units: u32) -> String {
        let mut out = Vec::new();
        let mut b = p.b;
        let mut left = units;
        while left > 0 && b < self.src.len() {
            let (c, n, u) = cp_at(self.src, b);
            if u > left {
                push_cp(&mut out, 0xFFFD);
                break;
            }
            push_cp(&mut out, if is_scalar(c) { c } else { 0xFFFD });
            b += n;
            left -= u;
        }
        String::from_utf8(out).unwrap()
    }

    fn token(kind: TokenKind, start: Pos, end: Pos, value: Option<Str>) -> Token {
        Token {
            kind,
            start: start.u,
            end: end.u,
            bend: end.b,
            value,
        }
    }

    /// graphql-js' readNextToken from the end of `prev`, comments skipped (what `lookahead`
    /// returns)
    // (not inlined: the parser's recursive functions keep small frames)
    #[inline(never)]
    pub fn next_token(&self, prev: &Token) -> Result<Token, Error> {
        if prev.kind == TokenKind::Eof {
            return Ok(prev.clone());
        }
        self.read_next(Pos {
            b: prev.bend,
            u: prev.end,
        })
    }

    fn read_next(&self, start: Pos) -> Result<Token, Error> {
        use TokenKind as K;
        let src = self.src;
        let mut p = start;
        while p.b < src.len() {
            let c = src[p.b];
            let punct = |k: TokenKind| {
                Ok(Self::token(
                    k,
                    p,
                    Pos {
                        b: p.b + 1,
                        u: p.u + 1,
                    },
                    None,
                ))
            };
            match c {
                b'\t' | b' ' | b',' | b'\n' => {
                    p.b += 1;
                    p.u += 1;
                    continue;
                }
                b'\r' => {
                    let n = if src.get(p.b + 1) == Some(&b'\n') {
                        2
                    } else {
                        1
                    };
                    p.b += n;
                    p.u += n as u32;
                    continue;
                }
                b'#' => {
                    p = self.read_comment(p);
                    continue;
                }
                b'!' => return punct(K::Bang),
                b'$' => return punct(K::Dollar),
                b'&' => return punct(K::Amp),
                b'(' => return punct(K::ParenL),
                b')' => return punct(K::ParenR),
                b'.' => {
                    if src.get(p.b + 1) == Some(&b'.') && src.get(p.b + 2) == Some(&b'.') {
                        return Ok(Self::token(
                            K::Spread,
                            p,
                            Pos {
                                b: p.b + 3,
                                u: p.u + 3,
                            },
                            None,
                        ));
                    }
                }
                b':' => return punct(K::Colon),
                b'=' => return punct(K::Equals),
                b'@' => return punct(K::At),
                b'[' => return punct(K::BracketL),
                b']' => return punct(K::BracketR),
                b'{' => return punct(K::BraceL),
                b'|' => return punct(K::Pipe),
                b'}' => return punct(K::BraceR),
                b'"' => {
                    if src.get(p.b + 1) == Some(&b'"') && src.get(p.b + 2) == Some(&b'"') {
                        return self.read_block_string(p);
                    }
                    return self.read_string(p);
                }
                _ => {}
            }
            let code = c as u32;
            if is_digit(code) || c == b'-' {
                return self.read_number(p, code);
            }
            if is_name_start(code) {
                return Ok(self.read_name(p));
            }
            let (cp, n, units) = cp_at(src, p.b);
            if cp == 0xFEFF {
                p.b += n;
                p.u += 1;
                continue;
            }
            let message = if c == b'\'' {
                "Unexpected single quote character ('), did you mean to use a double quote (\")?"
                    .to_string()
            } else if is_scalar(cp) || units == 2 {
                format!("Unexpected character: {}.", self.print_code_point_at(p))
            } else {
                format!("Invalid character: {}.", self.print_code_point_at(p))
            };
            return Err(syntax_error(p.u, &message));
        }
        Ok(Self::token(K::Eof, p, p, None))
    }

    /// graphql-js' readComment: the position after it
    fn read_comment(&self, start: Pos) -> Pos {
        let src = self.src;
        let mut p = Pos {
            b: start.b + 1,
            u: start.u + 1,
        };
        while p.b < src.len() {
            let c = src[p.b];
            if c == b'\n' || c == b'\r' {
                break;
            }
            let (cp, n, units) = cp_at(src, p.b);
            if is_scalar(cp) || units == 2 {
                p.b += n;
                p.u += units;
            } else {
                break;
            }
        }
        p
    }

    fn read_number(&self, start: Pos, first: u32) -> Result<Token, Error> {
        let mut p = start;
        let mut code = Some(first);
        let mut is_float = false;
        let adv = |p: &mut Pos| {
            p.b += 1;
            p.u += 1;
        };
        if first == b'-' as u32 {
            adv(&mut p);
            code = self.at(p.b);
        }
        if code == Some(0x30) {
            adv(&mut p);
            code = self.at(p.b);
            if code.is_some_and(is_digit) {
                return Err(syntax_error(
                    p.u,
                    &format!(
                        "Invalid number, unexpected digit after 0: {}.",
                        self.print_code_point_at(p)
                    ),
                ));
            }
        } else {
            p = self.read_digits(p, code)?;
            code = self.at(p.b);
        }
        if code == Some(0x2E) {
            is_float = true;
            adv(&mut p);
            code = self.at(p.b);
            p = self.read_digits(p, code)?;
            code = self.at(p.b);
        }
        if code == Some(0x45) || code == Some(0x65) {
            is_float = true;
            adv(&mut p);
            code = self.at(p.b);
            if code == Some(0x2B) || code == Some(0x2D) {
                adv(&mut p);
                code = self.at(p.b);
            }
            p = self.read_digits(p, code)?;
            code = self.at(p.b);
        }
        if code == Some(0x2E) || code.is_some_and(is_name_start) {
            return Err(syntax_error(
                p.u,
                &format!(
                    "Invalid number, expected digit but got: {}.",
                    self.print_code_point_at(p)
                ),
            ));
        }
        Ok(Self::token(
            if is_float {
                TokenKind::Float
            } else {
                TokenKind::Int
            },
            start,
            p,
            Some(Rc::from(&self.src[start.b..p.b])),
        ))
    }

    fn read_digits(&self, start: Pos, first: Option<u32>) -> Result<Pos, Error> {
        if !first.is_some_and(is_digit) {
            return Err(syntax_error(
                start.u,
                &format!(
                    "Invalid number, expected digit but got: {}.",
                    self.print_code_point_at(start)
                ),
            ));
        }
        let mut p = Pos {
            b: start.b + 1,
            u: start.u + 1,
        };
        while self.at(p.b).is_some_and(is_digit) {
            p.b += 1;
            p.u += 1;
        }
        Ok(p)
    }

    fn read_string(&self, start: Pos) -> Result<Token, Error> {
        let src = self.src;
        let mut p = Pos {
            b: start.b + 1,
            u: start.u + 1,
        };
        let mut chunk_start = p.b;
        let mut value: Vec<u8> = Vec::new();
        while p.b < src.len() {
            let c = src[p.b];
            if c == b'"' {
                value.extend_from_slice(&src[chunk_start..p.b]);
                return Ok(Self::token(
                    TokenKind::String,
                    start,
                    Pos {
                        b: p.b + 1,
                        u: p.u + 1,
                    },
                    Some(Rc::from(value)),
                ));
            }
            if c == b'\\' {
                value.extend_from_slice(&src[chunk_start..p.b]);
                let (cp, size) = if self.at(p.b + 1) == Some(0x75) {
                    if self.at(p.b + 2) == Some(0x7B) {
                        self.read_escaped_unicode_variable_width(p)?
                    } else {
                        self.read_escaped_unicode_fixed_width(p)?
                    }
                } else {
                    self.read_escaped_character(p)?
                };
                push_cp(&mut value, cp);
                // (an escape sequence read is ASCII: bytes = units)
                p.b += size;
                p.u += size as u32;
                chunk_start = p.b;
                continue;
            }
            if c == b'\n' || c == b'\r' {
                break;
            }
            let (cp, n, units) = cp_at(src, p.b);
            if is_scalar(cp) || units == 2 {
                p.b += n;
                p.u += units;
            } else {
                return Err(syntax_error(
                    p.u,
                    &format!(
                        "Invalid character within String: {}.",
                        self.print_code_point_at(p)
                    ),
                ));
            }
        }
        Err(syntax_error(p.u, "Unterminated string."))
    }

    /// `\u{…}`: (code point, size)
    fn read_escaped_unicode_variable_width(&self, p: Pos) -> Result<(u32, usize), Error> {
        let mut point: i32 = 0;
        let mut size: usize = 3;
        while size < 12 {
            // (the characters before are ASCII: bytes = units)
            let code = self.at(p.b + size);
            size += 1;
            if code == Some(0x7D) {
                if size < 5 || !is_scalar(point as u32) {
                    break;
                }
                return Ok((point as u32, size));
            }
            point = point.wrapping_shl(4) | code.map_or(-1, hex);
            if point < 0 {
                break;
            }
        }
        Err(syntax_error(
            p.u,
            &format!(
                "Invalid Unicode escape sequence: \"{}\".",
                self.slice_units(p, size as u32)
            ),
        ))
    }

    fn read_16bit_hex(&self, b: usize) -> i32 {
        let h = |i: usize| self.at(b + i).map_or(-1, hex);
        (h(0) << 12) | (h(1) << 8) | (h(2) << 4) | h(3)
    }

    fn read_escaped_unicode_fixed_width(&self, p: Pos) -> Result<(u32, usize), Error> {
        let code = self.read_16bit_hex(p.b + 2);
        if code >= 0 && is_scalar(code as u32) {
            return Ok((code as u32, 6));
        }
        if (0xD800..=0xDBFF).contains(&code)
            && self.at(p.b + 6) == Some(0x5C)
            && self.at(p.b + 7) == Some(0x75)
        {
            let trailing = self.read_16bit_hex(p.b + 8);
            if (0xDC00..=0xDFFF).contains(&trailing) {
                let cp = 0x10000 + (((code - 0xD800) as u32) << 10) + (trailing - 0xDC00) as u32;
                return Ok((cp, 12));
            }
        }
        Err(syntax_error(
            p.u,
            &format!(
                "Invalid Unicode escape sequence: \"{}\".",
                self.slice_units(p, 6)
            ),
        ))
    }

    fn read_escaped_character(&self, p: Pos) -> Result<(u32, usize), Error> {
        let v = match self.at(p.b + 1) {
            Some(0x22) => 0x22,
            Some(0x5C) => 0x5C,
            Some(0x2F) => 0x2F,
            Some(0x62) => 0x08,
            Some(0x66) => 0x0C,
            Some(0x6E) => 0x0A,
            Some(0x72) => 0x0D,
            Some(0x74) => 0x09,
            _ => {
                return Err(syntax_error(
                    p.u,
                    &format!(
                        "Invalid character escape sequence: \"{}\".",
                        self.slice_units(p, 2)
                    ),
                ))
            }
        };
        Ok((v, 2))
    }

    fn read_block_string(&self, start: Pos) -> Result<Token, Error> {
        let src = self.src;
        let mut p = Pos {
            b: start.b + 3,
            u: start.u + 3,
        };
        let mut chunk_start = p.b;
        let mut current: Vec<u8> = Vec::new();
        let mut lines: Vec<Vec<u8>> = Vec::new();
        while p.b < src.len() {
            let c = src[p.b];
            if c == b'"' && src.get(p.b + 1) == Some(&b'"') && src.get(p.b + 2) == Some(&b'"') {
                current.extend_from_slice(&src[chunk_start..p.b]);
                lines.push(current);
                let value = dedent_block_string_lines(&lines).join(&b'\n');
                return Ok(Self::token(
                    TokenKind::BlockString,
                    start,
                    Pos {
                        b: p.b + 3,
                        u: p.u + 3,
                    },
                    Some(Rc::from(value)),
                ));
            }
            if c == b'\\'
                && src.get(p.b + 1) == Some(&b'"')
                && src.get(p.b + 2) == Some(&b'"')
                && src.get(p.b + 3) == Some(&b'"')
            {
                current.extend_from_slice(&src[chunk_start..p.b]);
                chunk_start = p.b + 1;
                p.b += 4;
                p.u += 4;
                continue;
            }
            if c == b'\n' || c == b'\r' {
                current.extend_from_slice(&src[chunk_start..p.b]);
                lines.push(std::mem::take(&mut current));
                let n = if c == b'\r' && src.get(p.b + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                };
                p.b += n;
                p.u += n as u32;
                chunk_start = p.b;
                continue;
            }
            let (cp, n, units) = cp_at(src, p.b);
            if is_scalar(cp) || units == 2 {
                p.b += n;
                p.u += units;
            } else {
                return Err(syntax_error(
                    p.u,
                    &format!(
                        "Invalid character within String: {}.",
                        self.print_code_point_at(p)
                    ),
                ));
            }
        }
        Err(syntax_error(p.u, "Unterminated string."))
    }

    fn read_name(&self, start: Pos) -> Token {
        let mut b = start.b + 1;
        while self.at(b).is_some_and(is_name_continue) {
            b += 1;
        }
        let end = Pos {
            b,
            u: start.u + (b - start.b) as u32,
        };
        Self::token(
            TokenKind::Name,
            start,
            end,
            Some(Rc::from(&self.src[start.b..b])),
        )
    }
}

/// graphql-js' dedentBlockStringLines
pub fn dedent_block_string_lines(lines: &[Vec<u8>]) -> Vec<&[u8]> {
    let mut common_indent = usize::MAX;
    let mut first_non_empty: Option<usize> = None;
    let mut last_non_empty: isize = -1;
    for (i, line) in lines.iter().enumerate() {
        let indent = line.iter().take_while(|&&c| is_white_space(c)).count();
        if indent == line.len() {
            continue;
        }
        first_non_empty.get_or_insert(i);
        last_non_empty = i as isize;
        if i != 0 && indent < common_indent {
            common_indent = indent;
        }
    }
    let from = first_non_empty.unwrap_or(0);
    let to = (last_non_empty + 1) as usize;
    if from >= to {
        return Vec::new();
    }
    (from..to)
        .map(|i| {
            let line = &lines[i][..];
            if i == 0 {
                line
            } else {
                // (the indentation is ASCII whitespace: bytes = units)
                &line[common_indent.min(line.len())..]
            }
        })
        .collect()
}
