//! CSS values a canvas is given: fonts as they are written back, colours, lengths and angles.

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

/// `s` cut at the characters `at` matches, those inside parentheses aside; empty pieces left out.
pub(crate) fn split(s: &str, at: impl Fn(char) -> bool) -> Vec<&str> {
    let mut depth = 0;
    s.split(|c: char| {
        depth += (c == '(') as i32 - (c == ')') as i32;
        depth == 0 && at(c)
    })
    .map(str::trim)
    .filter(|p| !p.is_empty())
    .collect()
}

/// A CSS number. (Rust's own parser also takes `inf`, `nan` and the like.)
pub(crate) fn number(s: &str) -> Option<f64> {
    if !s.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'+' | b'-' | b'.' | b'e' | b'E')) || s.ends_with('.') {
        return None;
    }
    s.parse().ok()
}

/// A number with its unit cut off (`1.5em`: 1.5 and `em`).
fn dimension(s: &str) -> Option<(f64, &str)> {
    // (An `e` is the exponent's only when digits follow: `2em` is not `2e` and `m`.)
    let unit = s.char_indices().find(|&(i, c)| c.is_ascii_alphabetic() && !(matches!(c, 'e' | 'E') && s[i + 1..].starts_with(|n: char| n.is_ascii_digit() || matches!(n, '-' | '+'))));
    let at = unit.map_or(s.len(), |(i, _)| i);
    Some((number(&s[..at])?, &s[at..]))
}

/// A CSS length in px: `em` is the size of the font it counts in.
pub fn length(s: &str, em: f64) -> Option<f64> {
    let (v, unit) = dimension(s)?;
    Some(v * match unit {
        "px" => 1.0,
        "em" => em,
        "rem" => 16.0,
        "ex" | "ch" => em / 2.0,
        "pt" => 4.0 / 3.0,
        "pc" => 16.0,
        "in" => 96.0,
        "cm" => 96.0 / 2.54,
        "mm" => 96.0 / 25.4,
        "q" => 96.0 / 101.6,
        "" if v == 0.0 => 0.0,
        _ => return None,
    })
}

/// A CSS angle in degrees.
pub(crate) fn angle(s: &str) -> Option<f64> {
    let (v, unit) = dimension(s)?;
    Some(v * match unit {
        "deg" => 1.0,
        "rad" => 180.0 / std::f64::consts::PI,
        "grad" => 0.9,
        "turn" => 360.0,
        "" if v == 0.0 => 0.0,
        _ => return None,
    })
}

/// A CSS colour as red, green, blue and alpha from 0 to 1, not premultiplied; None for a value that is not one.
pub fn parse_color(value: &str) -> Option<[f64; 4]> {
    let s = value.trim().to_ascii_lowercase();
    if let Some(hex) = s.strip_prefix('#') {
        let digits: Vec<f64> = hex.chars().map(|c| c.to_digit(16).map(f64::from)).collect::<Option<_>>()?;
        let c: Vec<f64> = match digits.len() {
            3 | 4 => digits.iter().map(|d| d / 15.0).collect(),
            6 | 8 => digits.chunks(2).map(|d| (d[0] * 16.0 + d[1]) / 255.0).collect(),
            _ => return None,
        };
        return Some([c[0], c[1], c[2], c.get(3).copied().unwrap_or(1.0)]);
    }
    if let Some((name, body)) = s.strip_suffix(')').and_then(|s| s.split_once('(')) {
        return color_function(name, body.trim());
    }
    if s == "transparent" {
        return Some([0.0; 4]);
    }
    let rgb = if s == "currentcolor" { 0 } else { NAMED.binary_search_by_key(&s.as_str(), |n| n.0).map(|i| NAMED[i].1).ok()? };
    Some([(rgb >> 16) as f64 / 255.0, (rgb >> 8 & 255) as f64 / 255.0, (rgb & 255) as f64 / 255.0, 1.0])
}

fn color_function(name: &str, body: &str) -> Option<[f64; 4]> {
    // `a, b, c[, d]`, or `a b c [/ d]`.
    let commas = body.contains(',');
    let (parts, alpha) = if commas {
        let mut p: Vec<&str> = body.split(',').map(str::trim).collect();
        let alpha = if p.len() == 4 { p.pop() } else { None };
        (p, alpha)
    } else {
        let (main, alpha) = body.split_once('/').map_or((body, None), |(m, a)| (m, Some(a.trim())));
        (main.split_whitespace().collect(), alpha)
    };
    let [x, y, z] = parts[..] else { return None };
    if commas && [x, y, z].contains(&"none") {
        return None;
    }
    // A number, or a percentage of `whole`.
    let part = |s: &str, whole: f64| match s.strip_suffix('%') {
        _ if s == "none" => Some(0.0),
        Some(p) => Some(number(p)? / 100.0 * whole),
        None => number(s),
    };
    let hue = |s: &str| if s == "none" { Some(0.0) } else { number(s).or_else(|| angle(s)) };
    let a = alpha.map_or(Some(1.0), |a| part(a, 1.0))?.clamp(0.0, 1.0);
    let percents = |v: &[&str]| v.iter().filter(|p| p.ends_with('%')).count();
    let rgb = match name {
        "rgb" | "rgba" => {
            if commas && !matches!(percents(&parts), 0 | 3) {
                return None;
            }
            // (Channels are whole numbers of 255.)
            let c = |s| part(s, 255.0).map(|v| v.clamp(0.0, 255.0).round() / 255.0);
            [c(x)?, c(y)?, c(z)?]
        }
        "hsl" | "hsla" => {
            if commas && percents(&parts[1..]) != 2 {
                return None;
            }
            hsl(hue(x)?, part(y, 100.0)? / 100.0, part(z, 100.0)? / 100.0)
        }
        "hwb" if !commas => {
            let (h, w, b) = (hue(x)?, part(y, 100.0)?.max(0.0) / 100.0, part(z, 100.0)?.max(0.0) / 100.0);
            if w + b >= 1.0 { [w / (w + b); 3] } else { hsl(h, 1.0, 0.5).map(|c| c * (1.0 - w - b) + w) }
        }
        _ => return None,
    };
    Some([rgb[0], rgb[1], rgb[2], a])
}

fn hsl(h: f64, s: f64, l: f64) -> [f64; 3] {
    let (h, s, l) = (h.rem_euclid(360.0), s.clamp(0.0, 1.0), l.clamp(0.0, 1.0));
    [0.0, 8.0, 4.0].map(|n| {
        let k = (n + h / 30.0) % 12.0;
        l - s * l.min(1.0 - l) * (k - 3.0).min(9.0 - k).clamp(-1.0, 1.0)
    })
}

/// The named colours, by name.
const NAMED: [(&str, u32); 148] = [
    ("aliceblue", 0xf0f8ff),
    ("antiquewhite", 0xfaebd7),
    ("aqua", 0x00ffff),
    ("aquamarine", 0x7fffd4),
    ("azure", 0xf0ffff),
    ("beige", 0xf5f5dc),
    ("bisque", 0xffe4c4),
    ("black", 0x000000),
    ("blanchedalmond", 0xffebcd),
    ("blue", 0x0000ff),
    ("blueviolet", 0x8a2be2),
    ("brown", 0xa52a2a),
    ("burlywood", 0xdeb887),
    ("cadetblue", 0x5f9ea0),
    ("chartreuse", 0x7fff00),
    ("chocolate", 0xd2691e),
    ("coral", 0xff7f50),
    ("cornflowerblue", 0x6495ed),
    ("cornsilk", 0xfff8dc),
    ("crimson", 0xdc143c),
    ("cyan", 0x00ffff),
    ("darkblue", 0x00008b),
    ("darkcyan", 0x008b8b),
    ("darkgoldenrod", 0xb8860b),
    ("darkgray", 0xa9a9a9),
    ("darkgreen", 0x006400),
    ("darkgrey", 0xa9a9a9),
    ("darkkhaki", 0xbdb76b),
    ("darkmagenta", 0x8b008b),
    ("darkolivegreen", 0x556b2f),
    ("darkorange", 0xff8c00),
    ("darkorchid", 0x9932cc),
    ("darkred", 0x8b0000),
    ("darksalmon", 0xe9967a),
    ("darkseagreen", 0x8fbc8f),
    ("darkslateblue", 0x483d8b),
    ("darkslategray", 0x2f4f4f),
    ("darkslategrey", 0x2f4f4f),
    ("darkturquoise", 0x00ced1),
    ("darkviolet", 0x9400d3),
    ("deeppink", 0xff1493),
    ("deepskyblue", 0x00bfff),
    ("dimgray", 0x696969),
    ("dimgrey", 0x696969),
    ("dodgerblue", 0x1e90ff),
    ("firebrick", 0xb22222),
    ("floralwhite", 0xfffaf0),
    ("forestgreen", 0x228b22),
    ("fuchsia", 0xff00ff),
    ("gainsboro", 0xdcdcdc),
    ("ghostwhite", 0xf8f8ff),
    ("gold", 0xffd700),
    ("goldenrod", 0xdaa520),
    ("gray", 0x808080),
    ("green", 0x008000),
    ("greenyellow", 0xadff2f),
    ("grey", 0x808080),
    ("honeydew", 0xf0fff0),
    ("hotpink", 0xff69b4),
    ("indianred", 0xcd5c5c),
    ("indigo", 0x4b0082),
    ("ivory", 0xfffff0),
    ("khaki", 0xf0e68c),
    ("lavender", 0xe6e6fa),
    ("lavenderblush", 0xfff0f5),
    ("lawngreen", 0x7cfc00),
    ("lemonchiffon", 0xfffacd),
    ("lightblue", 0xadd8e6),
    ("lightcoral", 0xf08080),
    ("lightcyan", 0xe0ffff),
    ("lightgoldenrodyellow", 0xfafad2),
    ("lightgray", 0xd3d3d3),
    ("lightgreen", 0x90ee90),
    ("lightgrey", 0xd3d3d3),
    ("lightpink", 0xffb6c1),
    ("lightsalmon", 0xffa07a),
    ("lightseagreen", 0x20b2aa),
    ("lightskyblue", 0x87cefa),
    ("lightslategray", 0x778899),
    ("lightslategrey", 0x778899),
    ("lightsteelblue", 0xb0c4de),
    ("lightyellow", 0xffffe0),
    ("lime", 0x00ff00),
    ("limegreen", 0x32cd32),
    ("linen", 0xfaf0e6),
    ("magenta", 0xff00ff),
    ("maroon", 0x800000),
    ("mediumaquamarine", 0x66cdaa),
    ("mediumblue", 0x0000cd),
    ("mediumorchid", 0xba55d3),
    ("mediumpurple", 0x9370db),
    ("mediumseagreen", 0x3cb371),
    ("mediumslateblue", 0x7b68ee),
    ("mediumspringgreen", 0x00fa9a),
    ("mediumturquoise", 0x48d1cc),
    ("mediumvioletred", 0xc71585),
    ("midnightblue", 0x191970),
    ("mintcream", 0xf5fffa),
    ("mistyrose", 0xffe4e1),
    ("moccasin", 0xffe4b5),
    ("navajowhite", 0xffdead),
    ("navy", 0x000080),
    ("oldlace", 0xfdf5e6),
    ("olive", 0x808000),
    ("olivedrab", 0x6b8e23),
    ("orange", 0xffa500),
    ("orangered", 0xff4500),
    ("orchid", 0xda70d6),
    ("palegoldenrod", 0xeee8aa),
    ("palegreen", 0x98fb98),
    ("paleturquoise", 0xafeeee),
    ("palevioletred", 0xdb7093),
    ("papayawhip", 0xffefd5),
    ("peachpuff", 0xffdab9),
    ("peru", 0xcd853f),
    ("pink", 0xffc0cb),
    ("plum", 0xdda0dd),
    ("powderblue", 0xb0e0e6),
    ("purple", 0x800080),
    ("rebeccapurple", 0x663399),
    ("red", 0xff0000),
    ("rosybrown", 0xbc8f8f),
    ("royalblue", 0x4169e1),
    ("saddlebrown", 0x8b4513),
    ("salmon", 0xfa8072),
    ("sandybrown", 0xf4a460),
    ("seagreen", 0x2e8b57),
    ("seashell", 0xfff5ee),
    ("sienna", 0xa0522d),
    ("silver", 0xc0c0c0),
    ("skyblue", 0x87ceeb),
    ("slateblue", 0x6a5acd),
    ("slategray", 0x708090),
    ("slategrey", 0x708090),
    ("snow", 0xfffafa),
    ("springgreen", 0x00ff7f),
    ("steelblue", 0x4682b4),
    ("tan", 0xd2b48c),
    ("teal", 0x008080),
    ("thistle", 0xd8bfd8),
    ("tomato", 0xff6347),
    ("turquoise", 0x40e0d0),
    ("violet", 0xee82ee),
    ("wheat", 0xf5deb3),
    ("white", 0xffffff),
    ("whitesmoke", 0xf5f5f5),
    ("yellow", 0xffff00),
    ("yellowgreen", 0x9acd32),
];
