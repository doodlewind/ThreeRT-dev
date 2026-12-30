//! What the colour of each program of a recording depends on, found in the program itself: flow REC.json [target words]
use naga::*;
use std::collections::{HashMap, HashSet, BTreeMap};
use serde_json::{Value, json};

type Mask = u16;
const P: Mask = 1; const C: Mask = 2; const F: Mask = 4; const S: Mask = 8; const X: Mask = 16; const R: Mask = 32; const H: Mask = 64; const G: Mask = 128; const D: Mask = 256; const U: Mask = 512; const B: Mask = 1024;
/// What has to be worked out while one plays.
const LIVE: Mask = C | F | X | R | H | D | B;
fn names(m: Mask) -> String {
    [(P, "place"), (U, "constant"), (S, "slow"), (D, "distance"), (X, "footprint"), (C, "camera"), (F, "changing"), (B, "object"), (H, "shadow"), (R, "picture"), (G, "chosen")].iter().filter(|(b, _)| m & b != 0).map(|(_, n)| *n).collect::<Vec<_>>().join("+")
}
#[derive(Clone)]
struct Node { mask: Vec<Mask>, view: Option<Mask>, cost: u16, tex: bool, vertex: bool, inputs: Vec<usize>, what: String, rows: usize }
#[derive(Clone, Debug)]
enum T { N(usize), S(Vec<T>), A(Box<T>) }
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum Root { Local(usize, Handle<LocalVariable>), Private(Handle<GlobalVariable>) }
#[derive(Clone, Copy, Debug)]
enum Acc { I(u32), Dyn(usize) }
#[derive(Clone, Debug)]
enum E { V(T), Ptr(Root, Vec<Acc>), Glob(Handle<GlobalVariable>, Vec<Acc>) }
type Env = HashMap<Root, T>;

struct Run<'a> { m: &'a Module, n: Vec<Node>, env: Env, frames: usize, conds: Vec<usize>, vertex: bool, uniforms: &'a dyn Fn(u32, u32) -> Option<Vec<Mask>>, textures: &'a dyn Fn(u32, u32) -> Mask, buffers: &'a dyn Fn(u32, u32) -> Mask, depth: usize }
struct Frame { id: usize, args: Vec<E>, cache: HashMap<Handle<Expression>, E>, ret: Option<T> }

impl<'a> Run<'a> {
    fn node(&mut self, mask: Vec<Mask>, view: Option<Mask>, cost: u16, tex: bool, inputs: Vec<usize>, what: &str) -> usize { self.n.push(Node { mask, view, cost, tex, vertex: self.vertex, inputs, what: what.into(), rows: 0 }); self.n.len() - 1 }
    fn rows(&self, ty: Handle<Type>) -> usize { if let TypeInner::Matrix { rows, .. } = self.m.types[ty].inner { rows as usize } else { 0 } }
    fn width(&self, ty: Handle<Type>) -> usize { match &self.m.types[ty].inner { TypeInner::Vector { size, .. } => *size as usize, TypeInner::Matrix { columns, rows, .. } => *columns as usize * *rows as usize, _ => 1 } }
    fn all(&self, i: usize) -> Mask { self.n[i].mask.iter().fold(0, |a, b| a | b) }
    fn flat(&self, t: &T, to: &mut Vec<usize>) { match t { T::N(i) => to.push(*i), T::S(v) => v.iter().for_each(|t| self.flat(t, to)), T::A(t) => self.flat(t, to) } }
    fn one(&mut self, t: &T) -> usize { if let T::N(i) = t { return *i } let mut v = vec![]; self.flat(t, &mut v); let m = v.iter().fold(0, |a, i| a | self.all(*i)); self.node(vec![m], None, 0, false, v, "all of it") }
    fn zero(&mut self, ty: Handle<Type>) -> T { self.leaf(ty, 0, "zero") }
    fn leaf(&mut self, ty: Handle<Type>, mask: Mask, what: &str) -> T {
        match self.m.types[ty].inner.clone() {
            TypeInner::Struct { members, .. } => T::S(members.iter().map(|m| self.leaf(m.ty, mask, what)).collect()),
            TypeInner::Array { base, .. } => T::A(Box::new(self.leaf(base, mask, what))),
            _ => { let w = self.width(ty); let i = self.node(vec![mask; w], None, 0, false, vec![], what); self.n[i].rows = self.rows(ty); T::N(i) }
        }
    }
    /// A uniform's member at `offset`, each of its numbers as the recording saw it.
    fn uniform(&mut self, ty: Handle<Type>, offset: u32, seen: &Option<Vec<Mask>>, name: &str) -> T {
        match self.m.types[ty].inner.clone() {
            TypeInner::Struct { members, .. } => T::S(members.iter().map(|m| self.uniform(m.ty, offset + m.offset, seen, m.name.as_deref().unwrap_or(""))).collect()),
            TypeInner::Array { base, size, stride } => { let n = if let ArraySize::Constant(n) = size { n.get() } else { 1 }; let mut t = self.uniform(base, offset, seen, name); for i in 1..n.min(64) { let u = self.uniform(base, offset + i * stride, seen, name); t = self.phi(&t, &u) } T::A(Box::new(t)) }
            inner => {
                let camera = name.starts_with("camera");
                let at: Vec<u32> = match inner { TypeInner::Matrix { columns, rows, .. } => { let s = if rows as u32 == 3 { 4 } else { rows as u32 }; (0..columns as u32).flat_map(|c| (0..rows as u32).map(move |r| c * s + r)).collect() } _ => (0..self.width(ty) as u32).collect() };
                let mask = at.iter().map(|k| if camera { C } else { seen.as_ref().and_then(|s| s.get((offset / 4 + k) as usize).copied()).unwrap_or(U) }).collect::<Vec<_>>();
                // A matrix that changes puts something somewhere.
                let mask = if matches!(inner, TypeInner::Matrix { .. }) && !camera && mask.iter().any(|m| m & (F | S) != 0) { vec![B; mask.len()] } else { mask };
                let i = self.node(mask, None, 0, false, vec![], name); self.n[i].rows = self.rows(ty); T::N(i)
            }
        }
    }
    fn phi(&mut self, a: &T, b: &T) -> T {
        match (a, b) {
            (T::N(i), T::N(j)) => { if i == j { return T::N(*i) } let (x, y) = (self.n[*i].clone(), self.n[*j].clone()); let c = self.conds.iter().fold(0, |m, c| m | self.all(*c)); let w = x.mask.len().max(y.mask.len());
                let mask = (0..w).map(|k| x.mask[k.min(x.mask.len() - 1)] | y.mask[k.min(y.mask.len() - 1)] | c).collect(); let view = x.view.zip(y.view).map(|(a, b)| a | b | c); let mut v = vec![*i, *j]; v.extend(self.conds.iter()); let i = self.node(mask, view, 1, false, v, "either"); self.n[i].rows = x.rows; T::N(i) }
            (T::S(x), T::S(y)) => T::S(x.iter().zip(y).map(|(a, b)| self.phi(a, b)).collect()),
            (T::A(x), T::A(y)) => T::A(Box::new(self.phi(x, y))),
            _ => a.clone(),
        }
    }
    fn get(&mut self, t: &T, path: &[Acc]) -> T {
        let Some((first, rest)) = path.split_first() else { return t.clone() };
        match t {
            T::S(v) => { let Acc::I(i) = first else { let i = self.one(t); return T::N(i) }; let u = v[*i as usize].clone(); self.get(&u, rest) }
            T::A(u) => { let r = self.get(u, rest); if let Acc::Dyn(i) = first { self.with(&r, *i) } else { r } }
            T::N(i) => {
                let n = self.n[*i].clone();
                match first {
                    Acc::I(k) => { let w = n.mask.len(); // a column of a matrix, or a number of a vector
                        let r = if n.rows > 0 { let rows = n.rows; let c = *k as usize; self.node(n.mask[c * rows..(c + 1) * rows].to_vec(), None, 0, false, vec![*i], "column") } else { self.node(vec![n.mask[(*k as usize).min(w - 1)]], None, 0, false, vec![*i], "part") };
                        self.get(&T::N(r), rest) }
                    Acc::Dyn(d) => { let m = self.all(*i) | self.all(*d); let w = n.rows.max(1); let r = self.node(vec![m; w], None, 0, false, vec![*i, *d], "some part"); self.get(&T::N(r), rest) }
                }
            }
        }
    }
    fn with(&mut self, t: &T, i: usize) -> T { let m = self.all(i); match t { T::N(j) => { let mask = self.n[*j].mask.iter().map(|x| x | m).collect(); let rows = self.n[*j].rows; let k = self.node(mask, None, 0, false, vec![*j, i], "at"); self.n[k].rows = rows; T::N(k) } T::S(v) => T::S(v.iter().map(|t| self.with(t, i)).collect()), T::A(t) => T::A(Box::new(self.with(t, i))) } }
    fn put(&mut self, t: &T, path: &[Acc], v: &T) -> T {
        let Some((first, rest)) = path.split_first() else { return v.clone() };
        match t {
            T::S(all) => { let Acc::I(i) = first else { return t.clone() }; let mut all = all.clone(); let u = all[*i as usize].clone(); all[*i as usize] = self.put(&u, rest, v); T::S(all) }
            T::A(u) => { let new = self.put(u, rest, v); T::A(Box::new(self.phi(u, &new))) }
            T::N(i) => { let n = self.n[*i].clone(); let j = self.one(v); let m = self.all(j); let w = n.mask.len(); let mut mask = n.mask.clone();
                match (first, n.rows > 0) { (Acc::I(k), false) => mask[(*k as usize).min(w - 1)] = m, (Acc::I(k), true) => { let rows = n.rows; for r in 0..rows { mask[*k as usize * rows + r] = self.n[j].mask[r.min(self.n[j].mask.len() - 1)] } } _ => mask.iter_mut().for_each(|x| *x |= m) }
                let k = self.node(mask, None, 0, false, vec![*i, j], "with a part"); self.n[k].rows = n.rows; T::N(k) }
        }
    }
    fn load(&mut self, e: &E) -> T {
        match e {
            E::V(t) => t.clone(),
            E::Ptr(r, path) => { let t = self.env.get(r).cloned().unwrap_or_else(|| panic!("{r:?}")); self.get(&t, path) }
            E::Glob(h, path) => {
                let g = &self.m.global_variables[*h]; let b = g.binding.clone(); let (gr, bi) = b.map(|b| (b.group, b.binding)).unwrap_or((9, 9));
                let t = match g.space { AddressSpace::Uniform => { let s = (self.uniforms)(gr, bi); self.uniform(g.ty, 0, &s, g.name.as_deref().unwrap_or("")) } AddressSpace::Storage { .. } => { let m = (self.buffers)(gr, bi); let ty = g.ty; self.leaf(ty, m, "buffer") } _ => { let ty = g.ty; self.leaf(ty, P, "global") } };
                self.get(&t, path)
            }
        }
    }
    fn call(&mut self, f: &'a Function, args: Vec<E>) -> Option<T> {
        self.frames += 1; self.depth += 1; if self.depth > 60 { panic!("deep") }
        let mut fr = Frame { id: self.frames, args, cache: HashMap::new(), ret: None };
        for (h, l) in f.local_variables.iter() { let t = if let Some(i) = l.init { let e = self.eval(f, &mut fr, i); self.load(&e) } else { self.zero(l.ty) }; self.env.insert(Root::Local(fr.id, h), t); }
        self.block(f, &mut fr, &f.body);
        self.depth -= 1; let id = fr.id; self.env.retain(|k, _| !matches!(k, Root::Local(i, _) if *i == id)); fr.ret
    }
    fn merge(&mut self, a: Env, b: Env) -> Env { let mut r = Env::new(); let mut keys: Vec<_> = a.keys().copied().collect(); keys.sort_by_key(|k| format!("{k:?}")); for k in keys { if let Some(y) = b.get(&k) { let v = self.phi(&a[&k], y); r.insert(k, v); } } r }
    fn block(&mut self, f: &'a Function, fr: &mut Frame, b: &'a Block) {
        for s in b.iter() {
            match s {
                Statement::Emit(r) => for h in r.clone() { fr.cache.remove(&h); let e = self.eval(f, fr, h); fr.cache.insert(h, e); },
                Statement::Block(b) => self.block(f, fr, b),
                Statement::If { condition, accept, reject } => { let c = self.val(f, fr, *condition); let before = self.env.clone(); self.conds.push(c); self.block(f, fr, accept); let one = std::mem::replace(&mut self.env, before); self.block(f, fr, reject); let two = std::mem::take(&mut self.env); self.env = self.merge(one, two); self.conds.pop(); }
                Statement::Switch { selector, cases } => { let c = self.val(f, fr, *selector); self.conds.push(c); let before = self.env.clone(); let mut sum: Option<Env> = None; for k in cases { self.env = before.clone(); self.block(f, fr, &k.body); let e = std::mem::take(&mut self.env); sum = Some(match sum { Some(s) => self.merge(s, e), None => e }) } self.env = sum.unwrap_or(before); self.conds.pop(); }
                Statement::Loop { body, continuing, break_if } => for _ in 0..2 { let before = self.env.clone(); self.block(f, fr, body); self.block(f, fr, continuing); if let Some(b) = break_if { let c = self.val(f, fr, *b); self.conds.push(c) } let after = std::mem::take(&mut self.env); self.env = self.merge(before, after); if break_if.is_some() { self.conds.pop(); } },
                Statement::Return { value } => if let Some(v) = value { let e = self.eval(f, fr, *v); let t = self.load(&e); let conds = self.conds.clone(); let mut t = t; for c in conds { t = self.with(&t, c) } fr.ret = Some(match fr.ret.take() { Some(r) => self.phi(&r, &t), None => t }) },
                Statement::Store { pointer, value } => { let p = self.eval(f, fr, *pointer); let v = self.eval(f, fr, *value); let v = self.load(&v); if let E::Ptr(r, path) = p { let old = self.env[&r].clone(); let new = self.put(&old, &path, &v); self.env.insert(r, new); } }
                Statement::Call { function, arguments, result } => { let args = arguments.iter().map(|a| self.eval(f, fr, *a)).collect(); let r = self.call(&self.m.functions[*function], args); if let (Some(h), Some(r)) = (result, r) { fr.cache.insert(*h, E::V(r)); } }
                _ => {}
            }
        }
    }
    fn val(&mut self, f: &'a Function, fr: &mut Frame, h: Handle<Expression>) -> usize { let e = self.eval(f, fr, h); let t = self.load(&e); self.one(&t) }
    fn join(&mut self, v: Vec<usize>, w: usize, cost: u16, tex: bool, more: Mask, what: &str) -> usize { let m = v.iter().fold(more, |a, i| a | self.all(*i)); self.node(vec![m; w], None, cost, tex, v, what) }
    /// Number by number; one number counts for all.
    fn each(&mut self, v: Vec<usize>, cost: u16, what: &str) -> usize {
        let w = v.iter().map(|i| self.n[*i].mask.len()).max().unwrap_or(1);
        let mask = (0..w).map(|k| v.iter().fold(0, |a, i| { let m = &self.n[*i].mask; a | if m.len() == 1 { m[0] } else { *m.get(k).unwrap_or(&0) } })).collect();
        // A direction in the eye's space that something still scales.
        let seen: Vec<_> = v.iter().filter_map(|i| self.n[*i].view).collect(); let view = (seen.len() == 1 || seen.len() == v.len() && !seen.is_empty()).then(|| { let rest = v.iter().filter(|i| self.n[**i].view.is_none()).fold(0, |a, i| a | self.all(*i)); if rest & C != 0 { None } else { Some(seen.iter().fold(rest, |a, b| a | b)) } }).flatten();
        let rows = v.iter().map(|i| self.n[*i].rows).max().unwrap_or(0); let k = self.node(mask, view, cost, false, v, what); self.n[k].rows = rows; k
    }
    fn is_view(&self, f: &Function, h: Handle<Expression>) -> bool { if let Expression::Load { pointer } = f.expressions[h] { if let Expression::AccessIndex { base, index } = f.expressions[pointer] { if let Expression::GlobalVariable(g) = f.expressions[base] { if let TypeInner::Struct { members, .. } = &self.m.types[self.m.global_variables[g].ty].inner { return members[index as usize].name.as_deref() == Some("cameraViewMatrix") } } } } false }
    fn eval(&mut self, f: &'a Function, fr: &mut Frame, h: Handle<Expression>) -> E {
        if let Some(e) = fr.cache.get(&h) { return e.clone() }
        let n = |i: usize| E::V(T::N(i));
        let e = match &f.expressions[h] {
            Expression::Literal(_) => n(self.node(vec![0], None, 0, false, vec![], "number")),
            Expression::Constant(c) => { let ty = self.m.constants[*c].ty; E::V(self.zero(ty)) }
            Expression::Override(_) => n(self.node(vec![0], None, 0, false, vec![], "number")),
            Expression::ZeroValue(ty) => E::V(self.zero(*ty)),
            Expression::Compose { ty, components } => {
                let v: Vec<T> = components.iter().map(|c| { let e = self.eval(f, fr, *c); self.load(&e) }).collect();
                match self.m.types[*ty].inner { TypeInner::Struct { .. } => E::V(T::S(v)), TypeInner::Array { .. } => { let mut t = v[0].clone(); for u in &v[1..] { t = self.phi(&t, u) } E::V(T::A(Box::new(t))) }
                    _ => { let i: Vec<usize> = v.iter().map(|t| self.one(t)).collect(); let mask: Vec<Mask> = i.iter().flat_map(|i| self.n[*i].mask.clone()).collect(); let view = self.n[i[0]].view.filter(|_| i[1..].iter().all(|j| self.all(*j) == 0)); let k = self.node(mask, view, 0, false, i, "together"); self.n[k].rows = self.rows(*ty); n(k) } }
            }
            Expression::Access { base, index } => { let i = self.val(f, fr, *index); match self.eval(f, fr, *base) { E::Ptr(r, mut p) => { p.push(Acc::Dyn(i)); E::Ptr(r, p) } E::Glob(g, mut p) => { p.push(Acc::Dyn(i)); E::Glob(g, p) } E::V(t) => E::V(self.get(&t, &[Acc::Dyn(i)])) } }
            Expression::AccessIndex { base, index } => match self.eval(f, fr, *base) { E::Ptr(r, mut p) => { p.push(Acc::I(*index)); E::Ptr(r, p) } E::Glob(g, mut p) => { p.push(Acc::I(*index)); E::Glob(g, p) } E::V(t) => E::V(self.get(&t, &[Acc::I(*index)])) },
            Expression::Splat { size, value } => { let i = self.val(f, fr, *value); let m = self.all(i); n(self.node(vec![m; *size as usize], None, 0, false, vec![i], "spread")) }
            Expression::Swizzle { size, vector, pattern } => { let i = self.val(f, fr, *vector); let o = self.n[i].clone(); let w = *size as usize; let mask = pattern[..w].iter().map(|p| o.mask[(*p as usize).min(o.mask.len() - 1)]).collect(); n(self.node(mask, o.view.filter(|_| w == 3), 0, false, vec![i], "parts")) }
            Expression::FunctionArgument(i) => fr.args[*i as usize].clone(),
            Expression::GlobalVariable(g) => if matches!(self.m.global_variables[*g].space, AddressSpace::Private | AddressSpace::WorkGroup) { E::Ptr(Root::Private(*g), vec![]) } else { E::Glob(*g, vec![]) },
            Expression::LocalVariable(l) => E::Ptr(Root::Local(fr.id, *l), vec![]),
            Expression::Load { pointer } => { let p = self.eval(f, fr, *pointer); E::V(self.load(&p)) }
            Expression::ImageSample { image, coordinate, array_index, level, depth_ref, .. } => {
                let (m, name) = self.image(f, fr, *image); let mut v = vec![self.val(f, fr, *coordinate)];
                for h in array_index.iter().chain(depth_ref.iter()) { v.push(self.val(f, fr, *h)) }
                match level { SampleLevel::Exact(h) | SampleLevel::Bias(h) => v.push(self.val(f, fr, *h)), SampleLevel::Gradient { x, y } => { for h in [x, y] { let i = self.val(f, fr, *h); v.push(i) } } _ => {} }
                n(self.join(v, if depth_ref.is_some() { 1 } else { 4 }, 1, true, m, &name))
            }
            Expression::ImageLoad { image, coordinate, array_index, level, .. } => { let (m, name) = self.image(f, fr, *image); let mut v = vec![self.val(f, fr, *coordinate)]; for h in array_index.iter().chain(level.iter()) { v.push(self.val(f, fr, *h)) } n(self.join(v, 4, 1, true, m, &name)) }
            Expression::ImageQuery { .. } => n(self.node(vec![0; 3], None, 0, false, vec![], "size")),
            Expression::Unary { expr, .. } => { let i = self.val(f, fr, *expr); let o = self.n[i].clone(); n(self.node(o.mask, o.view, 0, false, vec![i], "minus")) }
            Expression::Binary { op, left, right } => {
                let (a, b) = (self.val(f, fr, *left), self.val(f, fr, *right)); let (x, y) = (self.n[a].rows, self.n[b].rows);
                if *op == BinaryOperator::Multiply && (x > 0 || y > 0) && self.n[a].mask.len() > 1 && self.n[b].mask.len() > 1 {
                    let (vl, vr) = (self.is_view(f, *left), self.is_view(f, *right));
                    let w = if x > 0 && y > 0 { x * (self.n[b].mask.len() / y) } else if x > 0 { x } else { self.n[b].mask.len() / y };
                    let r = self.join(vec![a, b], w, if x > 0 && y > 0 { 16 } else { 4 }, false, 0, "matrix");
                    if x > 0 && y > 0 { self.n[r].rows = x }
                    if vl && y == 0 { self.n[r].view = Some(self.all(b)) }
                    if vr && x == 0 { if let Some(m) = self.n[a].view { self.n[r].mask = vec![m; w] } }
                    return n(r)
                }
                n(self.each(vec![a, b], 1, "arithmetic"))
            }
            Expression::Select { condition, accept, reject } => { let v = vec![self.val(f, fr, *accept), self.val(f, fr, *reject), self.val(f, fr, *condition)]; n(self.each(v, 1, "select")) }
            Expression::Derivative { expr, .. } => { let i = self.val(f, fr, *expr); let w = self.n[i].mask.len(); let mask = self.n[i].mask.iter().map(|m| if *m & !U == 0 { 0 } else { m & !(C) | X }).collect::<Vec<_>>(); debug_assert!(mask.len() == w); n(self.node(mask, None, 1, false, vec![i], "footprint")) }
            Expression::Relational { argument, .. } => { let i = self.val(f, fr, *argument); n(self.join(vec![i], 1, 1, false, 0, "any")) }
            Expression::Math { fun, arg, arg1, arg2, arg3 } => {
                use MathFunction as M; let v: Vec<usize> = [Some(*arg), *arg1, *arg2, *arg3].into_iter().flatten().map(|h| self.val(f, fr, h)).collect(); let w = self.n[v[0]].mask.len();
                match fun {
                    M::Length | M::Distance => { let i = self.join(v, 1, 2, false, 0, "length"); let m = self.n[i].mask[0]; if m & C != 0 { self.n[i].mask[0] = m & !C | D } n(i) }
                    M::Dot => n(self.join(v, 1, 1, false, 0, "dot")),
                    M::Normalize => { let view = self.n[v[0]].view; let i = self.join(v, w, 2, false, 0, "direction"); self.n[i].view = view; n(i) }
                    M::Cross | M::Reflect | M::Refract | M::FaceForward | M::Outer | M::Inverse | M::Transpose => n(self.join(v, w, 3, false, 0, "geometry")),
                    M::Determinant => n(self.join(v, 1, 3, false, 0, "geometry")),
                    M::Pow => n(self.each(v, 3, "power")), M::SmoothStep => n(self.each(v, 4, "smoothstep")), M::Mix => n(self.each(v, 2, "mix")), M::Saturate | M::Abs => n(self.each(v, 0, "clamp")),
                    _ => n(self.each(v, 1, "function")),
                }
            }
            Expression::As { expr, .. } => { let i = self.val(f, fr, *expr); let o = self.n[i].clone(); n(self.node(o.mask, None, 0, false, vec![i], "as")) }
            Expression::Bitcast { expr, .. } => { let i = self.val(f, fr, *expr); let o = self.n[i].clone(); n(self.node(o.mask, None, 0, false, vec![i], "as")) }
            Expression::ArrayLength(_) => n(self.node(vec![0], None, 0, false, vec![], "length")),
            o => panic!("{o:?}"),
        };
        fr.cache.insert(h, e.clone()); e
    }
    fn image(&mut self, f: &'a Function, fr: &mut Frame, h: Handle<Expression>) -> (Mask, String) { match self.eval(f, fr, h) { E::Glob(g, _) => { let g = &self.m.global_variables[g]; let b = g.binding.clone().unwrap(); ((self.textures)(b.group, b.binding), format!("texture {}.{}", b.group, b.binding)) } _ => (P, "texture".into()) } }
    fn globals(&mut self) { let m = self.m; for (h, g) in m.global_variables.iter() { if matches!(g.space, AddressSpace::Private | AddressSpace::WorkGroup) { let t = self.zero(g.ty); self.env.insert(Root::Private(h), t); } } }
}

fn inputs(run: &mut Run, f: &Function, at: &dyn Fn(u32) -> Option<T>) -> Vec<E> {
    fn builtin(b: &BuiltIn) -> Mask { match b { BuiltIn::Position { .. } => C | X, BuiltIn::FrontFacing => P, _ => P } }
    f.arguments.iter().map(|a| E::V(match (&a.binding, &run.m.types[a.ty].inner.clone()) {
        (Some(Binding::Location { location, .. }), _) => at(*location).unwrap_or_else(|| run.leaf(a.ty, P, "corner")),
        (Some(Binding::BuiltIn(b)), _) => run.leaf(a.ty, builtin(b), "builtin"),
        (None, TypeInner::Struct { members, .. }) => T::S(members.iter().map(|m| match &m.binding { Some(Binding::Location { location, .. }) => at(*location).unwrap_or_else(|| run.leaf(m.ty, P, "corner")), Some(Binding::BuiltIn(b)) => run.leaf(m.ty, builtin(b), "builtin"), _ => run.leaf(m.ty, P, "corner") }).collect()),
        _ => run.leaf(a.ty, P, "corner"),
    })).collect()
}
fn outputs(m: &Module, f: &Function, t: &T) -> HashMap<u32, T> {
    let mut r = HashMap::new(); let Some(res) = &f.result else { return r };
    if let Some(Binding::Location { location, .. }) = res.binding { r.insert(location, t.clone()); }
    if let (TypeInner::Struct { members, .. }, T::S(v)) = (&m.types[res.ty].inner, t) { for (m, t) in members.iter().zip(v) { if let Some(Binding::Location { location, .. }) = m.binding { r.insert(location, t.clone()); } } } r
}

fn main() {
    let file = std::env::args().nth(1).unwrap(); let d: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let want = std::env::args().nth(2).unwrap_or("path".into());
    let num = |v: &Value| v.as_f64().unwrap_or(0.0);
    let textures = d["textures"].as_array().unwrap(); let buffers = d["buffers"].as_array().unwrap();
    // Pixels of each program in the pictures that were counted.
    let mut pixels: HashMap<u64, f64> = HashMap::new(); let seen: Vec<&Value> = d["seen"].as_array().unwrap().iter().filter(|s| s["kind"] == "all").collect();
    for s in &seen { let all = num(&s["w"]) * num(&s["h"]); for (k, v) in s["pixels"].as_object().unwrap() { let k: u64 = k.parse().unwrap(); if k > 0 { *pixels.entry(k - 1).or_default() += num(v) / all / seen.len() as f64 } } }
    let mut by: BTreeMap<u64, Vec<&Value>> = BTreeMap::new();
    for s in d["draws"].as_array().unwrap() { if s["target"].as_str().unwrap().contains(&want) { by.entry(s["pipeline"].as_u64().unwrap()).or_default().push(s) } }
    let mut out = vec![];
    for (id, draws) in by {
        let p = &d["pipelines"][id as usize]; if p["label"] == "watch" || p["fragment"].is_null() { continue }
        let class = |g: u32, b: u32| -> Option<Vec<Mask>> {
            let mut r: Option<Vec<Mask>> = None;
            for s in &draws { for u in s["uniforms"].as_array().unwrap() { if u["group"] == g && u["binding"] == b { if u["first"].is_null() { continue }
                let v = |k: &str| -> Vec<f64> { u[k].as_array().unwrap().iter().map(num).collect() }; let (lo, hi, ch) = (v("low"), v("high"), v("changes"));
                let m = r.get_or_insert_with(|| vec![0; lo.len()]);
                for k in 0..lo.len() { let size = (k / 4 * 4..(k / 4 * 4 + 4).min(lo.len())).map(|j| hi[j].abs().max(lo[j].abs())).filter(|x| *x < 1e30).fold(1e-9, f64::max); m[k] |= if ch[k] == 0.0 { U } else if (hi[k] - lo[k]) / size < 0.03 { S } else { F } } } } }
            r
        };
        let of = |g: u32, b: u32, what: &str| -> Vec<usize> { draws.iter().flat_map(|s| s["groups"][g as usize].as_array().into_iter().flatten().filter(|e| e["binding"] == b).filter_map(|e| e[what].as_u64().map(|x| x as usize)).collect::<Vec<_>>()).collect() };
        let texture = |g: u32, b: u32| -> Mask { of(g, b, "texture").iter().fold(0, |m, t| { let t = &textures[*t]; let live = num(&t["drawn"]) + num(&t["gpu"]) > 0.0; m | if live { if t["format"].as_str().unwrap().starts_with("depth") { H } else { R } } else { P } }) };
        let buffer = |g: u32, b: u32| -> Mask { of(g, b, "buffer").iter().fold(P, |m, t| m | if num(&buffers[*t]["gpu"]) > 0.0 { G } else { 0 }) };
        let code = |s: &str| d["modules"][p[s]["module"].as_u64().unwrap() as usize]["code"].as_str().unwrap().to_string();
        let parse = |c: &str| -> Result<Module, String> { front::wgsl::parse_str(&c.replace("diagnostic( off, derivative_uniformity );", "")).map_err(|e| e.emit_to_string(c).chars().take(500).collect()) };
        let (vm, fm) = match (parse(&code("vertex")), parse(&code("fragment"))) { (Ok(a), Ok(b)) => (a, b), (a, b) => { out.push(json!({"id": id, "label": p["label"], "error": a.err().or(b.err())})); continue } };
        // The corners first; what they hand on goes into the pixels.
        let mut run = Run { m: &vm, n: vec![], env: Env::new(), frames: 0, conds: vec![], vertex: true, uniforms: &class, textures: &texture, buffers: &buffer, depth: 0 };
        run.globals(); let ve = vm.entry_points.iter().find(|e| e.name == p["vertex"]["entry"].as_str().unwrap_or("main")).unwrap(); let args = inputs(&mut run, &ve.function, &|_| None); let t = run.call(&ve.function, args).unwrap(); let handed = outputs(&vm, &ve.function, &t); let nodes = std::mem::take(&mut run.n);
        let mut run = Run { m: &fm, n: nodes, env: Env::new(), frames: 0, conds: vec![], vertex: false, uniforms: &class, textures: &texture, buffers: &buffer, depth: 0 };
        run.globals(); let fe = fm.entry_points.iter().find(|e| e.name == p["fragment"]["entry"].as_str().unwrap_or("main")).unwrap(); let args = inputs(&mut run, &fe.function, &|l| handed.get(&l).cloned()); let t = run.call(&fe.function, args).unwrap(); let res = outputs(&fm, &fe.function, &t);
        let Some(T::N(colour)) = res.get(&0).cloned() else { continue };
        // Everything that the colour is made of.
        let mut reach = HashSet::new(); let mut todo = vec![colour]; while let Some(i) = todo.pop() { if reach.insert(i) { todo.extend(run.n[i].inputs.iter()) } }
        let mask = run.n[colour].mask[..3].iter().fold(0, |a, b| a | b);
        let (mut still, mut live, mut vlive, mut vstill, mut tstill) = (0u32, 0u32, 0u32, 0u32, HashSet::new()); let mut tlive: HashMap<String, Mask> = HashMap::new(); let mut edge: HashSet<usize> = HashSet::new(); let mut why: BTreeMap<String, u32> = BTreeMap::new();
        for &i in &reach { let n = &run.n[i]; let m = run.all(i); let l = m & LIVE != 0;
            if n.tex { if l { *tlive.entry(n.what.clone()).or_default() |= m } else { tstill.insert(n.what.clone()); } }
            let c = n.cost as u32; match (n.vertex, l) { (true, true) => vlive += c, (true, false) => vstill += c, (false, true) => { live += c; *why.entry(names(m & LIVE)).or_default() += c } (false, false) => still += c }
            if l && !n.vertex { for &j in &n.inputs { let o = run.all(j); if o & LIVE == 0 && o & P != 0 { edge.insert(j); } } } }
        let channels: usize = edge.iter().map(|i| run.n[*i].mask.iter().filter(|m| **m & P != 0).count()).sum();
        out.push(json!({"id": id, "label": p["label"], "share": pixels.get(&id).copied().unwrap_or(0.0), "colour": names(mask), "live": names(mask & LIVE), "alpha": names(run.n[colour].mask[3]), "still": still, "ops": live, "corner": vlive, "cornerStill": vstill, "stillTextures": tstill.len(), "liveTextures": tlive.len(), "edge": edge.len(), "channels": channels, "why": why, "blend": p["fragment"]["targets"][0]["blend"] }));
    }
    out.sort_by(|a, b| num(&b["share"]).total_cmp(&num(&a["share"])));
    println!("{}", serde_json::to_string(&out).unwrap());
}
