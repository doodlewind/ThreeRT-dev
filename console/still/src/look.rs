//! How a material is drawn, from its name: `app/dress.py` and `app/bodies.py` give those, and `app/materials.ts` has the
//! programs.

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
