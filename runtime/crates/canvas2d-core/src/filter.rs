//! `ctx.filter`: the filter functions of CSS (Filter Effects Module Level 1), read and turned into Skia's.
use skia_safe::{color_filters, image_filters, Color4f, ImageFilter, TileMode};

use crate::css;

#[derive(Clone, Debug, PartialEq)]
pub enum Filter {
    /// The standard deviation, px.
    Blur(f32),
    /// Rows of red, green, blue and alpha out of red, green, blue, alpha and one, on colours not premultiplied.
    Matrix([f32; 20]),
    /// Offset, standard deviation (px) and colour.
    DropShadow(f32, f32, f32, [f64; 4]),
}

/// A `filter` value: its functions in order (`none`: no function), or None for one that is not a filter, which a
/// canvas ignores. `em`: the size of the canvas's font, px. (A `url()`, an SVG filter, is not read.)
pub fn parse(value: &str, em: f64) -> Option<Vec<Filter>> {
    let value = value.trim().to_ascii_lowercase();
    if value == "none" {
        return Some(Vec::new());
    }
    let functions = css::split(&value, char::is_whitespace);
    if functions.is_empty() {
        return None;
    }
    functions.into_iter().map(|f| function(f, em)).collect()
}

fn function(f: &str, em: f64) -> Option<Filter> {
    let (name, args) = f.strip_suffix(')')?.split_once('(')?;
    let args = args.trim();
    // An amount: a number or a percentage, one when it is left out; never negative.
    let amount = || {
        let v = match args.strip_suffix('%') {
            _ if args.is_empty() => 1.0,
            Some(p) => css::number(p)? / 100.0,
            None => css::number(args)?,
        };
        (v >= 0.0).then_some(v as f32)
    };
    Some(match name {
        "blur" => {
            let r = if args.is_empty() { 0.0 } else { css::length(args, em)? };
            (r >= 0.0).then_some(Filter::Blur(r as f32))?
        }
        "drop-shadow" => {
            let mut parts = css::split(args, char::is_whitespace);
            // (The colour stands before or after the lengths; without one it is the text's, black on a canvas.)
            let mut color = [0.0, 0.0, 0.0, 1.0];
            if let Some(c) = parts.first().and_then(|p| css::parse_color(p)) {
                color = c;
                parts.remove(0);
            } else if let Some(c) = parts.last().and_then(|p| css::parse_color(p)) {
                color = c;
                parts.pop();
            }
            let v: Vec<f64> = parts.iter().map(|p| css::length(p, em)).collect::<Option<_>>()?;
            match v[..] {
                [x, y] => Filter::DropShadow(x as f32, y as f32, 0.0, color),
                [x, y, blur] if blur >= 0.0 => Filter::DropShadow(x as f32, y as f32, blur as f32, color),
                _ => return None,
            }
        }
        "hue-rotate" => Filter::Matrix(hue_rotate(if args.is_empty() { 0.0 } else { css::angle(args)? }.to_radians() as f32)),
        "brightness" => Filter::Matrix(linear(amount()?, 0.0)),
        "contrast" => amount().map(|v| Filter::Matrix(linear(v, 0.5 - 0.5 * v)))?,
        "invert" => amount().map(|v| v.min(1.0)).map(|v| Filter::Matrix(linear(1.0 - 2.0 * v, v)))?,
        "opacity" => {
            let mut m = linear(1.0, 0.0);
            m[18] = amount()?.min(1.0);
            Filter::Matrix(m)
        }
        "saturate" => Filter::Matrix(saturate(amount()?)),
        "grayscale" => Filter::Matrix(toward([0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722], amount()?.min(1.0))),
        "sepia" => Filter::Matrix(toward([0.393, 0.769, 0.189, 0.349, 0.686, 0.168, 0.272, 0.534, 0.131], amount()?.min(1.0))),
        _ => return None,
    })
}

fn colors(m: [f32; 9]) -> [f32; 20] {
    [m[0], m[1], m[2], 0.0, 0.0, m[3], m[4], m[5], 0.0, 0.0, m[6], m[7], m[8], 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0]
}

fn linear(slope: f32, offset: f32) -> [f32; 20] {
    let mut m = colors([slope, 0.0, 0.0, 0.0, slope, 0.0, 0.0, 0.0, slope]);
    (m[4], m[9], m[14]) = (offset, offset, offset);
    m
}

/// From no change (0) to `full` (1).
fn toward(full: [f32; 9], amount: f32) -> [f32; 20] {
    colors(std::array::from_fn(|i| full[i] * amount + if i % 4 == 0 { 1.0 - amount } else { 0.0 }))
}

fn saturate(s: f32) -> [f32; 20] {
    let l = [0.213, 0.715, 0.072];
    colors(std::array::from_fn(|i| l[i % 3] * (1.0 - s) + if i % 4 == 0 { s } else { 0.0 }))
}

fn hue_rotate(radians: f32) -> [f32; 20] {
    let (s, c) = radians.sin_cos();
    let (l, k) = ([0.213, 0.715, 0.072], [-0.213, -0.715, 0.928, 0.143, 0.140, -0.283, -0.787, 0.715, 0.072]);
    colors(std::array::from_fn(|i| l[i % 3] + c * (if i % 4 == 0 { 1.0 } else { 0.0 } - l[i % 3]) + s * k[i]))
}

/// The filters one after the other.
pub(crate) fn chain(filters: &[Filter]) -> Option<ImageFilter> {
    filters.iter().fold(None, |input, f| match f {
        Filter::Blur(r) => image_filters::blur((*r, *r), TileMode::Decal, input, None),
        Filter::Matrix(m) => image_filters::color_filter(color_filters::matrix_row_major(m, None), input, None),
        Filter::DropShadow(x, y, r, c) => image_filters::drop_shadow((*x, *y), (*r, *r), color4f(*c), None, input, None),
    })
}

pub(crate) fn color4f(c: [f64; 4]) -> Color4f {
    let c = c.map(|v| v.clamp(0.0, 1.0) as f32);
    Color4f::new(c[0], c[1], c[2], c[3])
}
