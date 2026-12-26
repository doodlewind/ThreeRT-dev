//! Writes and reads JSON without a library.
use alloc::{string::String, vec::Vec};
use core::fmt::Write;

#[derive(Default)]
pub struct Json {
    pub out: String,
    comma: bool,
}

impl Json {
    fn sep(&mut self) {
        if self.comma {
            self.out.push(',');
        }
        self.comma = true;
    }
    pub fn key(&mut self, k: &str) -> &mut Self {
        self.text(k);
        self.out.push(':');
        self.comma = false;
        self
    }
    pub fn open(&mut self, c: char) -> &mut Self {
        self.sep();
        self.out.push(c);
        self.comma = false;
        self
    }
    pub fn close(&mut self, c: char) -> &mut Self {
        self.out.push(c);
        self.comma = true;
        self
    }
    pub fn text(&mut self, s: &str) -> &mut Self {
        self.sep();
        self.out.push('"');
        for c in s.chars() {
            match c {
                '"' | '\\' => {
                    self.out.push('\\');
                    self.out.push(c);
                }
                c if c < ' ' => {
                    let _ = write!(self.out, "\\u{:04x}", c as u32);
                }
                c => self.out.push(c),
            }
        }
        self.out.push('"');
        self
    }
    /// What is not known is null.
    pub fn num(&mut self, v: Option<f32>) -> &mut Self {
        self.sep();
        let _ = match v.filter(|v| v.is_finite()) {
            None => write!(self.out, "null"),
            Some(v) if v == (v as i64) as f32 => write!(self.out, "{}", v as i64),
            Some(v) => write!(self.out, "{v:.3}"),
        };
        self
    }
    pub fn int(&mut self, v: u64) -> &mut Self {
        self.sep();
        let _ = write!(self.out, "{v}");
        self
    }
    pub fn bool(&mut self, v: bool) -> &mut Self {
        self.sep();
        self.out.push_str(if v { "true" } else { "false" });
        self
    }
}

/// What was read. Numbers are single precision, as everything here.
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Num(f32),
    Text(String),
    List(Vec<Value>),
    Map(Vec<(String, Value)>),
}

impl Value {
    pub fn read(text: &str) -> Option<Self> {
        let mut r = Reader { bytes: text.as_bytes(), at: 0 };
        let v = r.value(0)?;
        r.space();
        (r.at == r.bytes.len()).then_some(v)
    }
    /// Null where there is no such key.
    pub fn at(&self, key: &str) -> &Value {
        match self {
            Self::Map(all) => all.iter().find(|(k, _)| k == key).map_or(&Self::Null, |(_, v)| v),
            _ => &Self::Null,
        }
    }
    pub fn list(&self) -> &[Value] {
        if let Self::List(all) = self { all } else { &[] }
    }
    pub fn num(&self) -> Option<f32> {
        if let Self::Num(v) = self { Some(*v) } else { None }
    }
    pub fn text(&self) -> Option<&str> {
        if let Self::Text(v) = self { Some(v) } else { None }
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn space(&mut self) {
        while self.bytes.get(self.at).is_some_and(|b| b.is_ascii_whitespace()) {
            self.at += 1;
        }
    }
    /// Takes `b` if it comes next.
    fn next(&mut self, b: u8) -> bool {
        self.space();
        let found = self.bytes.get(self.at) == Some(&b);
        self.at += found as usize;
        found
    }
    fn word(&mut self, word: &str, v: Value) -> Option<Value> {
        self.bytes[self.at..].starts_with(word.as_bytes()).then(|| {
            self.at += word.len();
            v
        })
    }
    fn value(&mut self, depth: u8) -> Option<Value> {
        self.space();
        if depth > 32 {
            return None;
        }
        Some(match *self.bytes.get(self.at)? {
            b'{' => {
                self.at += 1;
                let mut all = Vec::new();
                while !self.next(b'}') {
                    if !all.is_empty() && !self.next(b',') {
                        return None;
                    }
                    self.space();
                    let key = self.string()?;
                    if !self.next(b':') {
                        return None;
                    }
                    all.push((key, self.value(depth + 1)?));
                }
                Value::Map(all)
            }
            b'[' => {
                self.at += 1;
                let mut all = Vec::new();
                while !self.next(b']') {
                    if !all.is_empty() && !self.next(b',') {
                        return None;
                    }
                    all.push(self.value(depth + 1)?);
                }
                Value::List(all)
            }
            b'"' => Value::Text(self.string()?),
            b't' => self.word("true", Value::Bool(true))?,
            b'f' => self.word("false", Value::Bool(false))?,
            b'n' => self.word("null", Value::Null)?,
            _ => {
                let rest = &self.bytes[self.at..];
                let n = rest.iter().take_while(|b| matches!(b, b'0'..=b'9' | b'+' | b'-' | b'.' | b'e' | b'E')).count();
                self.at += n;
                Value::Num(core::str::from_utf8(&rest[..n]).ok()?.parse().ok()?)
            }
        })
    }
    fn string(&mut self) -> Option<String> {
        if self.bytes.get(self.at) != Some(&b'"') {
            return None;
        }
        self.at += 1;
        let mut out = Vec::new();
        loop {
            let b = *self.bytes.get(self.at)?;
            self.at += 1;
            match b {
                b'"' => return String::from_utf8(out).ok(),
                b'\\' => {
                    let b = *self.bytes.get(self.at)?;
                    self.at += 1;
                    let c = match b {
                        b'n' => '\n',
                        b't' => '\t',
                        b'r' => '\r',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'u' => {
                            let mut hex = || {
                                let v = u32::from_str_radix(core::str::from_utf8(self.bytes.get(self.at..self.at + 4)?).ok()?, 16).ok()?;
                                self.at += 4;
                                Some(v)
                            };
                            let high = hex()?;
                            if (0xd800..0xdc00).contains(&high) {
                                self.at += 2;
                                let v = u32::from_str_radix(core::str::from_utf8(self.bytes.get(self.at..self.at + 4)?).ok()?, 16).ok()?;
                                self.at += 4;
                                char::from_u32(0x10000 + ((high - 0xd800) << 10) + v.checked_sub(0xdc00)?)?
                            } else {
                                char::from_u32(high)?
                            }
                        }
                        b => b as char,
                    };
                    out.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes());
                }
                b => out.push(b),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_what_json_can_say() {
        let v = Value::read(r#" {"a": [1, -2.5e3, "x\u00e9\n\ud83d\ude00", true, null], "b": {}, "c": []} "#).unwrap();
        assert_eq!(v.at("a").list()[1].num(), Some(-2500.0));
        assert_eq!(v.at("a").list()[2].text(), Some("xé\n😀"));
        assert_eq!((v.at("a").list().len(), v.at("b"), v.at("d")), (5, &Value::Map(Vec::new()), &Value::Null));
        for wrong in ["", "{", "[1,]", "{\"a\" 1}", "[1] 2", "\"a", "nul", "[1 2]"] {
            assert_eq!(Value::read(wrong), None, "{wrong}");
        }
    }
}
