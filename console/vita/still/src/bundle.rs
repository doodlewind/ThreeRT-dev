//! Materials as a compiler wrote them: a vertex and a fragment program each, the maps they read, and where every number
//! in their uniform buffers comes from. Nothing here knows GXM.
use crate::data::Reader;

pub const CONST: u32 = 0;
pub const VALUE: u32 = 1;
/// The result of one of the stage's steps.
const STEP: u32 = 5;
/// A kind, and a constant's bits, a name's index or a step's.
type Source = (u32, u32);

/// A number that is the same for a whole draw: computed here, not per vertex.
struct Step {
    op: u32,
    args: [Source; 3],
}
impl Step {
    fn run(&self, [a, b, c]: [f32; 3]) -> f32 {
        let pick = |test: bool| if test { b } else { c };
        match self.op {
            0 => a + b,
            1 => a - b,
            2 => a * b,
            3 => a.min(b),
            4 => a.max(b),
            5 => a.abs().max(b.abs()),
            6 => 1. / a,
            7 => 1. / a.sqrt(),
            8 => a.exp2(),
            9 => a.log2(),
            10 => pick(a < 0.),
            11 => pick(a >= 0.),
            12 => pick(a == 0.),
            _ => pick(a != 0.),
        }
    }
}

/// Which entries of a buffer to write: all of them, or those that differ from
/// one draw of a material to the next.
#[derive(Clone, Copy, PartialEq)]
pub enum Write {
    All,
    Moving,
}

pub struct Stage {
    steps: Vec<Step>,
    /// `float4 f[]`, then `half4 h[]`.
    uniforms: [Vec<Source>; 2],
    moving: [Vec<u16>; 2],
    moving_steps: Vec<u16>,
    results: Vec<f32>,
    /// What the uniforms hold now.
    pub numbers: [Vec<f32>; 2],
    pub gxp: Vec<u8>,
}
impl Stage {
    fn read(r: &mut Reader) -> Result<Self, String> {
        fn sources(r: &mut Reader) -> Result<Vec<Source>, String> {
            let n = r.word()? as usize;
            if n > 1024 || n % 4 != 0 {
                return Err("bad uniform count".into());
            }
            (0..n).map(|_| Ok((r.word()?, r.word()?))).collect()
        }
        let uniforms = [sources(r)?, sources(r)?];
        let count = r.word()?;
        if count > 256 {
            return Err("too many steps".into());
        }
        let mut steps = Vec::new();
        for _ in 0..count {
            let (op, n) = (r.word()?, r.word()? as usize);
            let mut args = [(CONST, 0); 3];
            if op > 13 || n > 3 {
                return Err("unknown step".into());
            }
            for arg in &mut args[..n] {
                *arg = (r.word()?, r.word()?);
            }
            steps.push(Step { op, args });
        }
        Ok(Self {
            results: vec![0.; steps.len()],
            numbers: [0, 1].map(|k| vec![0.; uniforms[k].len()]),
            moving: Default::default(),
            moving_steps: Vec::new(),
            uniforms,
            steps,
            gxp: bytes(r)?.to_vec(),
        })
    }
    fn check(&self, names: usize) -> Result<(), String> {
        let ok = |&(kind, at): &Source, steps: usize| match kind {
            CONST => true,
            VALUE => (at as usize) < names,
            STEP => (at as usize) < steps,
            _ => false,
        };
        let earlier = self.steps.iter().enumerate();
        if earlier
            .flat_map(|(n, s)| s.args.iter().map(move |a| (a, n)))
            .chain(self.uniforms.iter().flatten().map(|u| (u, self.steps.len())))
            .all(|(source, steps)| ok(source, steps))
        {
            Ok(())
        } else {
            Err("a uniform from nowhere".into())
        }
    }
    /// Finds what depends on the values that `moves` names.
    fn split(&mut self, moves: &[bool]) {
        let mut late = vec![false; self.steps.len()];
        let depends = |&(kind, at): &Source, late: &[bool]| match kind {
            VALUE => moves[at as usize],
            STEP => late[at as usize],
            _ => false,
        };
        for (n, step) in self.steps.iter().enumerate() {
            late[n] = step.args.iter().any(|a| depends(a, &late));
        }
        let pick = |list: Vec<bool>| {
            let some = list.iter().enumerate().filter(|(_, &m)| m);
            some.map(|(n, _)| n as u16).collect::<Vec<_>>()
        };
        self.moving = [0, 1].map(|k| {
            pick(self.uniforms[k].iter().map(|u| depends(u, &late)).collect())
        });
        self.moving_steps = pick(late);
    }
    pub fn moves(&self) -> bool {
        !self.moving[0].is_empty() || !self.moving[1].is_empty()
    }
    pub fn compute(&mut self, values: &[f32], what: Write) {
        let read = |(kind, at): Source, results: &[f32]| match kind {
            CONST => f32::from_bits(at),
            VALUE => values[at as usize],
            _ => results[at as usize],
        };
        let mut step = |n: usize| {
            let s = &self.steps[n];
            self.results[n] = s.run(s.args.map(|a| read(a, &self.results)));
        };
        if what == Write::All {
            (0..self.steps.len()).for_each(&mut step);
        } else {
            self.moving_steps.iter().for_each(|&n| step(n as usize));
        }
        for k in 0..2 {
            let (from, to) = (&self.uniforms[k], &mut self.numbers[k]);
            if what == Write::All {
                for (to, &from) in to.iter_mut().zip(from) {
                    *to = read(from, &self.results);
                }
            } else {
                for &n in &self.moving[k] {
                    to[n as usize] = read(from[n as usize], &self.results);
                }
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mix {
    Opaque,
    Premultiplied,
    Add,
}
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Number {
    F32,
    F16,
    I16,
    I16N,
    U8,
    U8N,
}
pub struct Attribute {
    pub name: String,
    pub stream: u16,
    pub offset: u16,
    pub format: Number,
    pub size: u8,
}
pub struct Sampler {
    pub parameter: String,
    /// Index of the map's name.
    pub map: usize,
    pub bias: f32,
}
pub struct Material {
    pub name: String,
    pub mix: Mix,
    /// Whether it lies in the scene's depth.
    pub depth: bool,
    pub strides: Vec<u16>,
    pub attributes: Vec<Attribute>,
    pub samplers: Vec<Sampler>,
    pub vertex: Stage,
    pub fragment: Stage,
}
pub struct Bundle {
    pub materials: Vec<Material>,
    pub names: Vec<String>,
}

fn bytes<'a>(r: &mut Reader<'a>) -> Result<&'a [u8], String> {
    let n = r.word()? as usize;
    let data = r.take(n.next_multiple_of(4))?;
    Ok(&data[..n])
}
fn text(r: &mut Reader) -> Result<String, String> {
    let s = std::str::from_utf8(bytes(r)?).map_err(|e| e.to_string())?;
    Ok(s.into())
}

impl Material {
    fn read(r: &mut Reader) -> Result<Self, String> {
        let name = text(r)?;
        let mix = match r.word()? {
            0 => Mix::Opaque,
            1 => Mix::Premultiplied,
            2 => Mix::Add,
            _ => return Err(format!("{name}: blend")),
        };
        let depth = r.word()? != 0;
        if r.word()? != 0 {
            return Err(format!("{name}: lines"));
        }
        let some = |n: u32| {
            let few = n <= 16;
            few.then_some(n).ok_or("bad material")
        };
        let strides = (0..some(r.word()?)?)
            .map(|_| Ok(r.word()? as u16))
            .collect::<Result<Vec<_>, String>>()?;
        let mut attributes = Vec::new();
        for _ in 0..some(r.word()?)? {
            let name = text(r)?;
            let (stream, offset, format, size) = (r.word()?, r.word()?, r.word()?, r.word()?);
            use Number::*;
            let format = *[F32, F16, I16, I16N, U8, U8N]
                .get(format as usize)
                .ok_or("vertex format")?;
            if stream as usize >= strides.len() || !(1..=4).contains(&size) {
                return Err(format!("{name}: bad attribute"));
            }
            attributes.push(Attribute {
                name,
                stream: stream as u16,
                offset: offset as u16,
                format,
                size: size as u8,
            });
        }
        let mut samplers = Vec::new();
        for _ in 0..some(r.word()?)? {
            samplers.push(Sampler {
                parameter: text(r)?,
                map: r.word()? as usize,
                bias: r.scalar()?,
            });
        }
        Ok(Self {
            name,
            mix,
            depth,
            strides,
            attributes,
            samplers,
            vertex: Stage::read(r)?,
            fragment: Stage::read(r)?,
        })
    }
}

impl Bundle {
    /// `moving` are the names of values that change within a run of draws.
    pub fn read(data: &[u8], moving: &[&str]) -> Result<Self, String> {
        let mut r = Reader(data);
        r.version(b"GXM1")?;
        if r.word()? != 1 {
            return Err("another version of the materials".into());
        }
        let count = r.word()?;
        if count > 512 {
            return Err("too many materials".into());
        }
        let mut materials = (0..count)
            .map(|_| Material::read(&mut r))
            .collect::<Result<Vec<_>, _>>()?;
        let count = r.word()?;
        let names = (0..count)
            .map(|_| text(&mut r))
            .collect::<Result<Vec<_>, _>>()?;
        r.finish()?;
        let moves: Vec<bool> = names
            .iter()
            .map(|n| moving.contains(&n.split('.').next().unwrap()))
            .collect();
        for m in &mut materials {
            if m.samplers.iter().any(|s| s.map >= names.len()) {
                return Err(format!("{}: map from nowhere", m.name));
            }
            for stage in [&mut m.vertex, &mut m.fragment] {
                stage.check(names.len())?;
                stage.split(&moves);
            }
        }
        Ok(Self { materials, names })
    }
    pub fn find(&self, name: &str) -> Option<usize> {
        self.materials.iter().position(|m| m.name == name)
    }
    pub fn material(&self, name: &str) -> Result<usize, String> {
        self.find(name).ok_or_else(|| format!("no material {name}"))
    }
    pub fn name(&self, name: &str) -> Option<usize> {
        self.names.iter().position(|n| n == name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// `(a + 2) * b` and `b`, once in floats and once in halves.
    fn sample() -> Vec<u8> {
        let mut words: Vec<u32> = vec![u32::from_le_bytes(*b"GXM1"), 1, 1];
        let text = |words: &mut Vec<u32>, s: &str| {
            words.push(s.len() as u32);
            for part in s.as_bytes().chunks(4) {
                let mut four = [0; 4];
                four[..part.len()].copy_from_slice(part);
                words.push(u32::from_le_bytes(four));
            }
        };
        text(&mut words, "plain");
        words.extend([0, 1, 0, 1, 20, 1]);
        text(&mut words, "a_position");
        words.extend([0, 0, 2, 3, 1]);
        text(&mut words, "s_map");
        words.extend([2, 1f32.to_bits()]);
        for _ in 0..2 {
            words.extend([4, STEP, 1, VALUE, 1, CONST, 3f32.to_bits(), VALUE, 0]);
            words.extend([0, 2]);
            words.extend([0, 2, VALUE, 0, CONST, 2f32.to_bits()]);
            words.extend([2, 2, STEP, 0, VALUE, 1]);
            text(&mut words, "GXP");
        }
        words.push(3);
        for name in ["a.x", "b", "map"] {
            text(&mut words, name);
        }
        words.iter().flat_map(|w| w.to_le_bytes()).collect()
    }
    #[test]
    fn numbers_follow_the_values_they_are_made_of() {
        let mut b = Bundle::read(&sample(), &["a"]).unwrap();
        let m = &mut b.materials[0];
        assert_eq!((m.name.as_str(), m.mix, m.depth), ("plain", Mix::Opaque, true));
        assert_eq!((m.strides[0], m.samplers[0].map), (20, 2));
        let s = &mut m.vertex;
        s.compute(&[1., 5., 0.], Write::All);
        assert_eq!(s.numbers[0], [15., 5., 3., 1.]);
        assert!(s.moves());
        // `b` alone keeps still between two draws of a run.
        s.compute(&[4., 7., 0.], Write::Moving);
        assert_eq!(s.numbers[0], [42., 5., 3., 4.]);
    }
    #[test]
    fn a_file_that_ends_early_is_refused() {
        let data = sample();
        for n in (0..data.len()).step_by(4) {
            assert!(Bundle::read(&data[..n], &[]).is_err());
        }
    }
}
