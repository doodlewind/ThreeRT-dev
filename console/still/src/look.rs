//! How a material is drawn, from its name: `app/dress.py` and `app/bodies.py` give those, and `app/materials.ts` has the
//! programs.

/// The lists that a picture needs, by their numbers in `Still::views`: of the view, and with ground that mirrors of the view
/// beside a mirror and of that. `app/dress.py views` has them in this order.
pub const VIEWS: [&[usize]; 2] = [&[0], &[1, 2]];
/// How many times larger an error may be in a mirror: its picture is smaller, and water never lies still. `app/dress.py views`
/// has the same number for what stands.
pub const COARSER: f32 = 3.0;

/// The programs of one material.
#[derive(Clone, Debug, PartialEq)]
pub struct Look<'a> {
    /// In the view.
    pub view: &'a str,
    /// The same while nothing mirrors: wet ground as if it were dry.
    pub dry: &'a str,
    /// In the picture of what the ground mirrors: it does not mirror itself, nor what blends.
    pub mirrored: Option<String>,
    /// The surface whose map it has.
    pub map: Option<&'a str>,
}
impl<'a> Look<'a> {
    /// "mapped:wall" is the program `mapped` with the map of `wall`.
    pub fn of(name: &'a str) -> Self {
        let (view, map) = name.split_once(':').map_or((name, None), |(program, key)| (program, Some(key)));
        let dry = match view {
            "wet" => "plain",
            "mappedwet" => "mapped",
            _ => view,
        };
        let solid = dry == view && !matches!(view, "glass" | "shade" | "rain");
        Self { view, dry, mirrored: solid.then(|| format!("{view}.m")), map }
    }
}
