//! The state of EdinburghRT's walk as its script writes it. Made by console/state of ThreeRT from the game's own state: change the
//! game and build again, not this file.
#![allow(dead_code, clippy::excessive_precision)]
#![cfg_attr(rustfmt, rustfmt_skip)]

/// Numbers in a row.
pub const LENGTH: usize = 189;
/// The first number of a row: of the names and kinds of all others.
pub const DIGEST: f32 = 10623778.0;
/// What each number is, for messages.
pub const NAMES: [&str; LENGTH] = [
    "digest",
    "camera.x",
    "camera.y",
    "camera.eye",
    "camera.yaw",
    "camera.pitch",
    "camera.range",
    "camera.fov",
    "player.x",
    "player.y",
    "player.z",
    "player.yaw",
    "player.speed",
    "player.cycle",
    "player.seconds",
    "player.facing",
    "player.tilt",
    "player.turn",
    "player.acceleration",
    "player.wind",
    "player.continuous",
    "weather.hour",
    "weather.porch",
    "weather.lamp",
    "weather.street",
    "weather.rain",
    "weather.cover",
    "weather.wet",
    "weather.seconds",
    "weather.traffic",
    "weather.headlights",
    "weather.gi",
    "weather.reflections",
    "sky.sun.x",
    "sky.sun.y",
    "sky.sun.z",
    "sky.sunlight.r",
    "sky.sunlight.g",
    "sky.sunlight.b",
    "sky.power",
    "sky.disc",
    "sky.zenith.r",
    "sky.zenith.g",
    "sky.zenith.b",
    "sky.horizon.r",
    "sky.horizon.g",
    "sky.horizon.b",
    "sky.glare.r",
    "sky.glare.g",
    "sky.glare.b",
    "sky.brightness",
    "sky.ground.r",
    "sky.ground.g",
    "sky.ground.b",
    "sky.haze.r",
    "sky.haze.g",
    "sky.haze.b",
    "sky.density",
    "lamps[0]",
    "lamps[1]",
    "lamps[2]",
    "lamps[3]",
    "lamps[4]",
    "lamps[5]",
    "lamps[6]",
    "lamps[7]",
    "cars[0].x",
    "cars[0].y",
    "cars[0].z",
    "cars[0].distance",
    "cars[0].turn",
    "cars[0].curvature",
    "cars[0].wheel",
    "cars[0].steer",
    "cars[0].braking",
    "cars[0].yaw",
    "cars[0].pitch",
    "cars[0].roll",
    "cars[1].x",
    "cars[1].y",
    "cars[1].z",
    "cars[1].distance",
    "cars[1].turn",
    "cars[1].curvature",
    "cars[1].wheel",
    "cars[1].steer",
    "cars[1].braking",
    "cars[1].yaw",
    "cars[1].pitch",
    "cars[1].roll",
    "people[0].x",
    "people[0].y",
    "people[0].z",
    "people[0].yaw",
    "people[0].cycle",
    "people[0].open",
    "people[1].x",
    "people[1].y",
    "people[1].z",
    "people[1].yaw",
    "people[1].cycle",
    "people[1].open",
    "people[2].x",
    "people[2].y",
    "people[2].z",
    "people[2].yaw",
    "people[2].cycle",
    "people[2].open",
    "people[3].x",
    "people[3].y",
    "people[3].z",
    "people[3].yaw",
    "people[3].cycle",
    "people[3].open",
    "people[4].x",
    "people[4].y",
    "people[4].z",
    "people[4].yaw",
    "people[4].cycle",
    "people[4].open",
    "people[5].x",
    "people[5].y",
    "people[5].z",
    "people[5].yaw",
    "people[5].cycle",
    "people[5].open",
    "people[6].x",
    "people[6].y",
    "people[6].z",
    "people[6].yaw",
    "people[6].cycle",
    "people[6].open",
    "people[7].x",
    "people[7].y",
    "people[7].z",
    "people[7].yaw",
    "people[7].cycle",
    "people[7].open",
    "people[8].x",
    "people[8].y",
    "people[8].z",
    "people[8].yaw",
    "people[8].cycle",
    "people[8].open",
    "people[9].x",
    "people[9].y",
    "people[9].z",
    "people[9].yaw",
    "people[9].cycle",
    "people[9].open",
    "people[10].x",
    "people[10].y",
    "people[10].z",
    "people[10].yaw",
    "people[10].cycle",
    "people[10].open",
    "people[11].x",
    "people[11].y",
    "people[11].z",
    "people[11].yaw",
    "people[11].cycle",
    "people[11].open",
    "people[12].x",
    "people[12].y",
    "people[12].z",
    "people[12].yaw",
    "people[12].cycle",
    "people[12].open",
    "people[13].x",
    "people[13].y",
    "people[13].z",
    "people[13].yaw",
    "people[13].cycle",
    "people[13].open",
    "people[14].x",
    "people[14].y",
    "people[14].z",
    "people[14].yaw",
    "people[14].cycle",
    "people[14].open",
    "people[15].x",
    "people[15].y",
    "people[15].z",
    "people[15].yaw",
    "people[15].cycle",
    "people[15].open",
    "tour",
    "stop",
    "paused",
];

struct Row<'a>(&'a [f32]);
impl Row<'_> {
    fn number(&mut self) -> f32 {
        let (first, rest) = self.0.split_first().unwrap();
        self.0 = rest;
        *first
    }
    fn flag(&mut self) -> bool {
        self.number() != 0.0
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Camera {
    pub x: f32,
    pub y: f32,
    pub eye: f32,
    pub yaw: f32,
    pub pitch: f32,
    pub range: f32,
    pub fov: f32,
}
impl Camera {
    fn take(r: &mut Row) -> Self {
        Self {
            x: r.number(),
            y: r.number(),
            eye: r.number(),
            yaw: r.number(),
            pitch: r.number(),
            range: r.number(),
            fov: r.number(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Player {
    pub x: f32,
    pub y: f32,
    pub z: f32,
    pub yaw: f32,
    pub speed: f32,
    pub cycle: f32,
    pub seconds: f32,
    pub facing: f32,
    pub tilt: f32,
    pub turn: f32,
    pub acceleration: f32,
    pub wind: f32,
    pub continuous: bool,
}
impl Player {
    fn take(r: &mut Row) -> Self {
        Self {
            x: r.number(),
            y: r.number(),
            z: r.number(),
            yaw: r.number(),
            speed: r.number(),
            cycle: r.number(),
            seconds: r.number(),
            facing: r.number(),
            tilt: r.number(),
            turn: r.number(),
            acceleration: r.number(),
            wind: r.number(),
            continuous: r.flag(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Weather {
    pub hour: f32,
    pub porch: f32,
    pub lamp: bool,
    pub street: f32,
    pub rain: f32,
    pub cover: f32,
    pub wet: f32,
    pub seconds: f32,
    pub traffic: f32,
    pub headlights: bool,
    pub gi: bool,
    pub reflections: bool,
}
impl Weather {
    fn take(r: &mut Row) -> Self {
        Self {
            hour: r.number(),
            porch: r.number(),
            lamp: r.flag(),
            street: r.number(),
            rain: r.number(),
            cover: r.number(),
            wet: r.number(),
            seconds: r.number(),
            traffic: r.number(),
            headlights: r.flag(),
            gi: r.flag(),
            reflections: r.flag(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Sky {
    pub sun: [f32; 3],
    pub sunlight: [f32; 3],
    pub power: f32,
    pub disc: f32,
    pub zenith: [f32; 3],
    pub horizon: [f32; 3],
    pub glare: [f32; 3],
    pub brightness: f32,
    pub ground: [f32; 3],
    pub haze: [f32; 3],
    pub density: f32,
}
impl Sky {
    fn take(r: &mut Row) -> Self {
        Self {
            sun: std::array::from_fn(|_| r.number()),
            sunlight: std::array::from_fn(|_| r.number()),
            power: r.number(),
            disc: r.number(),
            zenith: std::array::from_fn(|_| r.number()),
            horizon: std::array::from_fn(|_| r.number()),
            glare: std::array::from_fn(|_| r.number()),
            brightness: r.number(),
            ground: std::array::from_fn(|_| r.number()),
            haze: std::array::from_fn(|_| r.number()),
            density: r.number(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Car {
    pub x: f32,
    pub y: f32,
    pub z: f32,
    pub distance: f32,
    pub turn: f32,
    pub curvature: f32,
    pub wheel: f32,
    pub steer: f32,
    pub braking: bool,
    pub yaw: f32,
    pub pitch: f32,
    pub roll: f32,
}
impl Car {
    fn take(r: &mut Row) -> Self {
        Self {
            x: r.number(),
            y: r.number(),
            z: r.number(),
            distance: r.number(),
            turn: r.number(),
            curvature: r.number(),
            wheel: r.number(),
            steer: r.number(),
            braking: r.flag(),
            yaw: r.number(),
            pitch: r.number(),
            roll: r.number(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Person {
    pub x: f32,
    pub y: f32,
    pub z: f32,
    pub yaw: f32,
    pub cycle: f32,
    pub open: f32,
}
impl Person {
    fn take(r: &mut Row) -> Self {
        Self {
            x: r.number(),
            y: r.number(),
            z: r.number(),
            yaw: r.number(),
            cycle: r.number(),
            open: r.number(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct State {
    pub camera: Camera,
    pub player: Player,
    pub weather: Weather,
    pub sky: Sky,
    pub lamps: [f32; 8],
    pub cars: [Car; 2],
    pub people: [Person; 16],
    pub tour: f32,
    pub stop: f32,
    pub paused: bool,
}
impl State {
    fn take(r: &mut Row) -> Self {
        Self {
            camera: Camera::take(r),
            player: Player::take(r),
            weather: Weather::take(r),
            sky: Sky::take(r),
            lamps: std::array::from_fn(|_| r.number()),
            cars: std::array::from_fn(|_| Car::take(r)),
            people: std::array::from_fn(|_| Person::take(r)),
            tour: r.number(),
            stop: r.number(),
            paused: r.flag(),
        }
    }
}

impl State {
    /// Fails if the script was built for another state, or if a number is none.
    pub fn read(row: &[f32]) -> Result<Self, String> {
        if row.len() != LENGTH || row[0] != DIGEST {
            return Err(format!("the script and the program are not of one build: {} numbers of {:?}, not {LENGTH} of {DIGEST:?}", row.len(), row.first()));
        }
        if let Some(n) = row.iter().position(|v| !v.is_finite()) {
            return Err(format!("{} is {}", NAMES[n], row[n]));
        }
        Ok(Self::take(&mut Row(&row[1..])))
    }
}

/// What the game knows from the start.
pub mod facts {
    #[derive(Clone, Copy, Debug)]
    pub struct Stop {
        pub name: &'static str,
        pub x: f32,
        pub y: f32,
    }

    pub const BAKED: [f32; 2] = [13.24, 16.51];

    pub const STATURES: [f32; 16] = [1.0, 1.0316417420440898, 1.0301822587757539, 0.997148352494233, 0.9670976266731458, 0.9714669043805678, 1.005685373881658, 1.0339562302083563, 1.0267046167127158, 0.991516629377169, 0.9652033102569139, 0.9752916869000442, 1.0112280537667202, 1.0354184700775024, 1.022556730516993, 0.9860978256008506];

    pub const STOPS: [Stop; 9] = [Stop { name: "Royal Mile", x: -43.58, y: 316.18 }, Stop { name: "The arcade", x: -32.64, y: 302.67 }, Stop { name: "Parliament Square", x: -21.17, y: 308.19 }, Stop { name: "High Street", x: -30.52, y: 323.37 }, Stop { name: "Cathedral porch", x: 51.88, y: 333.01 }, Stop { name: "St Giles’ Cathedral", x: -42.4, y: 315.97 }, Stop { name: "Tron Kirk", x: -39.82, y: 315.92 }, Stop { name: "The east end", x: 44.91, y: 311.2 }, Stop { name: "The close", x: -45.26, y: 326.58 }];
}
