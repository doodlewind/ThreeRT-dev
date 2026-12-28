//! How a material is drawn, from its name: `app/dress.py` and `app/bodies.py` give those, and `app/materials.ts` has the
//! programs.

/// The lists that a picture needs, by their numbers in `Still::views`: of the view, and with ground that mirrors of the view
/// beside a mirror and of that. `app/dress.py views` has them in this order.
pub const VIEWS: [&[usize]; 2] = [&[0], &[1, 2]];
/// How many times larger an error may be in a mirror: its picture is smaller, and water never lies still. `app/dress.py views`
/// has the same number for what stands.
pub const COARSER: f32 = 3.0;

/// What the name of a program ends in that has all lights, no lamps, or no sun: `App::hours` says which will do. An app whose
/// lights do not change apart from each other has the first alone.
pub const HOURS: [&str; 3] = ["", ".d", ".e"];
/// And that of a sky without the sun: `Dome`.
pub const FAR: &str = ".f";

/// The programs of one material.
#[derive(Clone, Debug, PartialEq)]
pub struct Look<'a> {
    /// In the view. What lies in the shade of a body is not there: it is on the ground.
    pub view: Option<&'a str>,
    /// The same while nothing mirrors: wet ground as if it were dry. Water itself is not there then.
    pub dry: Option<&'a str>,
    /// In the picture of what the ground mirrors: it does not mirror itself, nor what blends.
    pub mirrored: Option<String>,
    /// In the picture of what bodies keep from the ground, from above (`Above`).
    pub above: Option<String>,
    /// In the view and in that while nothing mirrors, for ground that is in that picture.
    pub near: [Option<String>; 2],
    /// The surface whose map it has.
    pub map: Option<&'a str>,
}
impl<'a> Look<'a> {
    /// "mapped:wall" is the program `mapped` with the map of `wall`.
    pub fn of(name: &'a str) -> Self {
        let (view, map) = name.split_once(':').map_or((name, None), |(program, key)| (program, Some(key)));
        let dry = match view {
            "wet" => Some("plain"),
            "mappedwet" => Some("mapped"),
            "water" => None,
            _ => Some(view),
        };
        let solid = dry == Some(view) && !matches!(view, "glass" | "shade" | "rain");
        let (shade, body, ground) = (view == "shade", matches!(view, "body" | "mappedbody" | "bent" | "mappedbent"), matches!(view, "plain" | "mapped" | "wet" | "mappedwet" | "water"));
        Self {
            view: (!shade).then_some(view),
            dry: dry.filter(|_| !shade),
            mirrored: solid.then(|| format!("{view}.m")),
            above: if shade { Some(view.into()) } else { body.then(|| format!("{view}.s")) },
            near: [Some(view), dry].map(|name| name.filter(|_| ground).map(|name| format!("{name}.n"))),
            map,
        }
    }
}
