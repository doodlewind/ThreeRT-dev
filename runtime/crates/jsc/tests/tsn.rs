//! The compiled page (`tsn` feature) behind the engine API. `node tools/tsn/test.ts` compiles tests/tsn/*.js and runs this
//! twice, the second time with a collection at every few allocations and the heap verified after them.
//!
//! One test: a process has one page, on one thread.
use std::cell::{Cell, RefCell};
use std::rc::Rc;

use threert_jsc::{self as jsc, Context, Ctx, JSType, JsString, Persistent, TypedArrayType, Value};

struct Dropped(Rc<Cell<usize>>);
impl Drop for Dropped {
    fn drop(&mut self) {
        self.0.set(self.0.get() + 1);
    }
}

fn items(c: Ctx, v: Value) -> Vec<Value> {
    (0..v.len(c)).map(|i| v.at(c, i)).collect()
}

#[test]
fn compiled_page() {
    let stress = std::env::var_os("TSN2_GC_STRESS").is_some();
    let context = Context::new("test");
    let c = context.ctx();
    let g = c.global();
    let dropped = Rc::new(Cell::new(0));

    let native = c.object();
    native.set(c, "add", c.function(|c, _, a| Ok(c.num(a[0].to_num(c) + a[1].to_num(c)))));
    native.set(c, "fail", c.function(|c, _, a| Err(a[0].to_string(c))));
    native.set(c, "call", c.function(|c, _, a| c.call(a[0], None, &a[1..])));
    native.set(c, "make", c.function(|c, _, a| {
        let o = c.object();
        o.set(c, "id", a[0]);
        // (in a Vec, where the collector does not look)
        let list: Vec<Value> = (0..20).map(|i| c.str(&format!("{i} of {}", a[0].to_num(c)))).collect();
        o.set(c, "list", c.array(&list));
        o.set(c, "bytes", c.typed_array(TypedArrayType::Uint8, 3, &[7, 8, 9]));
        assert_eq!(o.get(c, "list").at(c, 19).to_string(c), format!("19 of {}", a[0].to_num(c)));
        Ok(o)
    }));
    native.set(c, "buffer", c.function(|c, _, a| {
        let n = a[0].to_u32(c) as usize;
        let mut bytes = vec![0; n];
        bytes[999] = 1;
        Ok(jsc::array_buffer(c, bytes))
    }));
    let count = dropped.clone();
    native.set(c, "counter", c.function(move |c, _, a| {
        let (n, held) = (a[0].to_num(c), Dropped(count.clone()));
        Ok(c.function(move |c, _, _| {
            let _ = &held;
            Ok(c.num(n))
        }))
    }));
    g.set(c, "native", native);

    // Scripts are found by their text.
    c.eval(include_str!("tsn/page.js"), "page.js").unwrap();
    let error = c.eval("1 + 1", "other.js").unwrap_err();
    assert!(error.starts_with("other.js (SHA-256 ") && error.contains("is not part of this build") && error.contains("page.js"), "{error}");
    let error = c.eval(include_str!("tsn/throws.js"), "throws.js").unwrap_err();
    assert!(error.contains("TypeError: while it runs"), "{error}");
    assert_eq!(g.get(c, "before").to_num(c), 1.0);

    let page = g.get(c, "page");
    let call = |name: &str, args: &[Value]| c.call(page.get(c, name), Some(page), args);

    // Values, both ways.
    let kinds = items(c, call("kinds", &[]).unwrap());
    use JSType::*;
    assert_eq!(kinds.iter().map(|v| v.kind(c)).collect::<Vec<_>>(), [Undefined, Null, Boolean, Number, String, Object, Symbol, BigInt, Object, Object]);
    assert_eq!(kinds.iter().map(|v| v.is_nullish(c)).collect::<Vec<_>>()[..3], [true, true, false]);
    assert!(kinds[8].is_array(c) && !kinds[5].is_array(c) && kinds[8].len(c) == 3);
    assert!(kinds[9].is_function(c) && !kinds[5].is_function(c) && kinds[9].is_object(c));
    assert!(kinds[2].to_bool(c) && !kinds[0].to_bool(c) && kinds[4].to_bool(c) && !c.str("").to_bool(c) && !c.num(f64::NAN).to_bool(c));
    assert!(kinds[0].to_num(c).is_nan() && kinds[1].to_num(c) == 0.0 && c.str("12").to_num(c) == 12.0 && kinds[6].to_num(c).is_nan());
    assert_eq!(kinds[5].to_string(c), "[object Object]");
    assert!(kinds[5].get(c, "nothing").is_undefined(c) && kinds[0].get(c, "x").is_undefined(c) && kinds[3].at(c, 0).is_undefined(c));
    let numbers = items(c, call("numbers", &[]).unwrap());
    let want = [0.0, -0.0, 1.0, -1.0, 2147483648.0, -2147483648.0, 4294967301.0, 1e300, f64::NAN, f64::INFINITY, 0.1];
    for (v, want) in numbers.iter().zip(want) {
        assert!(v.to_num(c).to_bits() == want.to_bits() || want.is_nan() && v.to_num(c).is_nan());
        assert_eq!(v.kind(c), Number);
    }
    assert_eq!((numbers[4].to_i32(c), numbers[6].to_u32(c), numbers[8].to_i32(c)), (i32::MIN, 5, 0));
    assert_eq!(call("add", &[c.num(2.5), c.int32(-3)]).unwrap().to_num(c), -0.5);
    assert_eq!(call("add", &[c.str("a日"), c.str_utf16(&[0xd83d, 0xde00])]).unwrap().to_string(c), "a日😀");
    assert_eq!(call("bound", &[]).unwrap().to_num(c), 21.0);
    let strings = items(c, call("strings", &[]).unwrap());
    let texts: Vec<_> = strings.iter().map(|s| s.to_string(c)).collect();
    assert_eq!(texts[..5], ["", "plain", "é", "日本語", "😀"]);
    assert_eq!((texts[5].as_str(), texts[6].as_str()), ("lone \u{fffd}", format!("{}ü", "a".repeat(40)).as_str()));
    assert_eq!(strings[5].to_js_string(c).utf16().last(), Some(&0xd800));
    assert_eq!(strings[4].to_js_string(c).utf16(), JsString::new("😀").utf16());
    assert_eq!(strings[6].len(c), 41);
    // JSON
    let v = c.json(r#"{"b":[1,{"x":"é"}],"a":null}"#);
    assert_eq!(v.to_json(c).unwrap(), r#"{"b":[1,{"x":"é"}],"a":null}"#);
    assert_eq!(call("sortKeys", &[v]).unwrap().to_string(c), r#"{"a":null,"b":[1,{"x":"é"}]}"#);
    assert!(c.json("{no").is_undefined(c) && c.undefined().to_json(c).is_none());

    // Bytes
    let views = items(c, call("views", &[]).unwrap());
    use TypedArrayType as T;
    assert_eq!(views.iter().map(|v| v.typed_kind(c)).collect::<Vec<_>>(), [T::Float32, T::None, T::ArrayBuffer, T::Uint16, T::BigInt64, T::Uint8]);
    assert_eq!(views[0].bytes(c).unwrap(), [2f32.to_le_bytes(), 3f32.to_le_bytes()].concat());
    assert_eq!(views[1].view_bytes(c).unwrap(), [4, 5, 6, 7, 8, 9, 10, 11]);
    assert!(views[2].view_bytes(c).is_none() && views[2].bytes(c).unwrap().len() == 32);
    assert_eq!(views[3].bytes(c).unwrap(), [2, 3, 4, 5, 6, 7]);
    assert_eq!(views[5].bytes(c).unwrap(), []);
    views[2].bytes(c).unwrap()[2] = 200;
    assert_eq!(views[3].at(c, 0).to_num(c), 968.0);
    assert!(kinds[5].bytes(c).is_none() && kinds[4].bytes(c).is_none() && c.num(3.0).bytes(c).is_none());
    assert_eq!(c.typed_array(T::Float64, 2, &[0; 16]).len(c), 2);
    assert_eq!(jsc::array_buffer(c, Vec::new()).bytes(c).unwrap(), []);

    // Errors across the boundary
    let error = call("fail", &[c.str("too far")]).unwrap_err();
    assert!(error.contains("RangeError: too far"), "{error}");
    assert_eq!(call("failPlain", &[]).unwrap_err(), "just text");
    let caught = call("caught", &[]).unwrap();
    assert_eq!(caught.to_json(c).unwrap(), r#"[true,"from native","string"]"#);
    let error = call("through", &[c.num(5.0)]).unwrap_err();
    assert!(error.contains("the bottom"), "{error}");
    assert!(c.call(c.num(1.0), None, &[]).is_err() && c.call(c.undefined(), None, &[]).is_err());
    assert_eq!(call("add", &[c.num(1.0), c.num(1.0)]).unwrap().to_num(c), 2.0);

    // Microtasks run when the host's own call returns, not when a nested one does.
    call("order", &[]).unwrap();
    assert_eq!(g.get(c, "log").to_json(c).unwrap(), r#"["call","nested","end","microtask","another"]"#);
    call("reject", &[]).unwrap();

    // Names the page's runtime defines are not tsn's own.
    assert_eq!(call("host", &[]).unwrap().to_json(c).unwrap(), r#"["undefined","undefined","undefined","undefined","undefined"]"#);
    let performance = c.object();
    performance.set(c, "now", c.function(|c, _, _| Ok(c.num(1234.0))));
    g.set(c, "performance", performance);
    assert_eq!(call("now", &[]).unwrap().to_num(c), 1234.0);

    // A package's module, by the function its loader asks for.
    let run = c.compiled(include_str!("tsn/module.js"), "module.js").unwrap();
    let (namespace, asked) = (Persistent::new(c, c.object()), Rc::new(RefCell::new(std::string::String::new())));
    let seen = asked.clone();
    let load = c.function(move |c, _, a| {
        *seen.borrow_mut() = a[0].to_string(c);
        let math = c.object();
        math.set(c, "double", c.function(|c, _, a| Ok(c.num(2.0 * a[0].to_num(c)))));
        Ok(math)
    });
    c.call(run, None, &[c.undefined(), c.undefined(), namespace.get(), load]).unwrap();
    assert_eq!((asked.borrow().as_str(), namespace.get().get(c, "value").to_num(c)), ("./math.js", 42.0));
    assert!(c.compiled("export {}", "gone.js").unwrap_err().contains("gone.js"));

    // WebAssembly, by the bytes of a module
    let module = |bytes: &[u8]| c.typed_array(T::Uint8, bytes.len(), bytes);
    let answers = call("wasm", &[module(include_bytes!("tsn/divide.wasm")), module(b"\0asm\x01\0\0\0")]).unwrap().to_json(c).unwrap();
    let known = r#"[3,4,"RuntimeError: divide by zero","RuntimeError: memory access out of bounds",0,65536,4,true,false,"CompileError: "#;
    assert!(answers.starts_with(known) && answers.contains("the app was built without this module"), "{answers}");

    // The collector: what native code holds stays, what it does not hold goes, and takes its memory with it.
    let held = Persistent::new(c, c.str(&"held ".repeat(3)));
    let n = if stress { 300 } else { 20000 };
    assert_eq!(call("churn", &[c.int32(n)]).unwrap().to_num(c), (0..n).map(|i| {
        let j = (i * 7) % 50;
        // the item last kept in that place
        let last = if j <= i % 50 { i - i % 50 + j } else { i - i % 50 + j - 50 };
        if last >= 0 { (last + 7) as f64 } else { 0.0 }
    }).sum::<f64>());
    assert_eq!(call("buffers", &[c.int32(n)]).unwrap().to_num(c), n as f64);
    assert_eq!(call("functions", &[c.int32(n)]).unwrap().to_num(c), (n as f64) * (n as f64 - 1.0) / 2.0);
    assert_eq!(call("watch", &[c.int32(n)]).unwrap().to_num(c), n as f64);
    c.gc();
    c.gc();
    let s = c.stats();
    assert!(dropped.get() + 100 > n as usize, "{} of {n} closures dropped", dropped.get());
    assert!(s.external < 200_000 && s.major > 0, "{s:?}");
    assert_eq!(held.get().to_string(c), "held held held ");
    // What the page let go of is told once each, after a call into the page, and nothing else is.
    call("host", &[]).unwrap();
    let gone = call("told", &[]).unwrap();
    let (count, sum) = (gone.at(c, 0).to_num(c), gone.at(c, 1).to_num(c));
    let all = (0..n).filter(|i| i % 3 == 2);
    assert!(count <= all.clone().count() as f64 && count + 50.0 > all.clone().count() as f64, "{count} of {n} told");
    assert!(sum <= all.map(f64::from).sum::<f64>() && gone.at(c, 2).to_bool(c));
    drop(held);
    let mut roots: Vec<_> = (0..1000).map(|i| Persistent::new(c, c.str(&format!("root {i}")))).collect();
    c.gc();
    roots.retain({ let mut i = 0; move |_| { i += 1; i % 2 == 0 } });
    c.gc();
    let more = Persistent::new(c, c.str("in a freed place"));
    assert!(roots.iter().enumerate().all(|(i, r)| r.get().to_string(c) == format!("root {}", 2 * i + 1)));
    assert_eq!(more.get().to_string(c), "in a freed place");

    // Another page in the process says what is wrong, on this thread or another.
    drop(context);
    for other in [std::thread::spawn(inert).join().unwrap(), inert()] {
        assert!(other.contains("runs once in a process"), "{other}");
    }
    println!("{:?}", c.stats());
}

fn inert() -> String {
    let other = Context::new("second");
    let c = other.ctx();
    c.global().set(c, "x", c.function(|c, _, _| Ok(c.undefined())));
    assert!(c.str("x").is_undefined(c) && c.object().get(c, "x").is_undefined(c) && c.json("[1]").len(c) == 0);
    assert!(c.call(c.undefined(), None, &[]).is_err());
    c.eval(include_str!("tsn/page.js"), "page.js").unwrap_err()
}
