//! A font as CSS writes it: what `ctx.font` reads back after it was set, the same on both backends.

/// The `font` shorthand of a parsed font: style, weight (`bold` for 700, nothing for 400), `small-caps`, the size in
/// px, the families (quoted unless a generic family or one identifier).
pub fn font_shorthand(italic: bool, oblique: bool, weight: u16, small_caps: bool, size: f64, families: &[String]) -> String {
    let mut s = String::new();
    if italic {
        s.push_str(if oblique { "oblique " } else { "italic " });
    }
    match weight {
        400 => {}
        700 => s.push_str("bold "),
        w => {
            s.push_str(&w.to_string());
            s.push(' ');
        }
    }
    if small_caps {
        s.push_str("small-caps ");
    }
    s.push_str(&fmt_num(size));
    s.push_str("px ");
    for (i, f) in families.iter().enumerate() {
        if i > 0 {
            s.push_str(", ");
        }
        if is_generic(f) || (is_identifier_sequence(f) && !f.contains(' ')) {
            s.push_str(f);
        } else {
            s.push('"');
            s.push_str(&f.replace('\\', "\\\\").replace('"', "\\\""));
            s.push('"');
        }
    }
    s
}

/// Shortest decimal for a CSS number (Chrome prints up to 6 significant digits).
pub fn fmt_num(v: f64) -> String {
    if v == v.trunc() && v.abs() < 1e15 {
        return format!("{}", v as i64);
    }
    let s = format!("{:.6}", v);
    let s = s.trim_end_matches('0').trim_end_matches('.');
    s.to_string()
}

pub fn is_generic(f: &str) -> bool {
    matches!(f, "serif" | "sans-serif" | "monospace" | "cursive" | "fantasy" | "system-ui" | "math" | "emoji" | "fangsong" | "ui-serif" | "ui-sans-serif" | "ui-monospace" | "ui-rounded")
}

pub fn is_identifier_sequence(f: &str) -> bool {
    f.split(' ').all(|w| {
        let mut ch = w.chars();
        match ch.next() {
            None => false,
            Some(c) if c.is_ascii_digit() => false,
            Some('-') => {
                let rest: Vec<char> = w.chars().skip(1).collect();
                !rest.is_empty() && !rest[0].is_ascii_digit() && rest.iter().all(|c| c.is_alphanumeric() || *c == '-' || *c == '_' || !c.is_ascii())
            }
            Some(c) => (c.is_alphabetic() || c == '_' || !c.is_ascii()) && ch.all(|c| c.is_alphanumeric() || c == '-' || c == '_' || !c.is_ascii()),
        }
    })
}
