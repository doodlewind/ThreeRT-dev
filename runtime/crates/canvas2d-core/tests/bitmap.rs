//! Immutable bitmap uploads preserve all future readers and never detach an image.
use threert_canvas2d_core::{codec, bitmap_version, decode_image, encode_png, insert_decoded, insert_image, registry, with_bitmap, with_bitmap_upload};

#[test]
fn upload_keeps_exact_pixels_and_snapshot() {
    let pixels = [112, 80, 209, 137].repeat(512 * 512);
    let jpeg = codec::encode(512, 512, &pixels, false, codec::Format::Jpeg(0.8)).unwrap();
    assert!(jpeg.capacity() < pixels.len()/2);
    check_upload(jpeg);
    // Android's fast PNG encoder can produce a stream larger than the
    // pixels. Those images must stay resident rather than retain both.
    check_upload(encode_png(512, 512, &pixels));
}

#[test]
fn idle_pixels_are_dropped_and_come_back() {
    let pixels = [112, 80, 209, 137].repeat(512 * 512);
    let jpeg = codec::encode(512, 512, &pixels, false, codec::Format::Jpeg(0.8)).unwrap();
    let decoded = decode_image(&jpeg).unwrap();
    let raw = decoded.data.clone();
    let id = insert_decoded(decoded, jpeg);
    let plain = insert_image(codec::Decoded { width: 1, height: 1, data: vec![9; 4] });
    let resident = || registry::SURFACES.with_borrow(|s| s[&id].resident());
    threert_canvas2d_core::trim();
    assert_eq!(resident(), raw.len(), "a new image gets a round to be used");
    assert_eq!(with_bitmap(id, |b| b.data == raw), Some(true));
    threert_canvas2d_core::trim();
    assert_eq!(resident(), raw.len(), "looked at since the last round");
    threert_canvas2d_core::trim();
    assert_eq!(resident(), 0);
    assert_eq!(with_bitmap(id, |b| b.data == raw), Some(true), "decoded again");
    assert_eq!(with_bitmap(plain, |b| b.data.to_vec()), Some(vec![9; 4]), "nothing to decode it from");
}

fn check_upload(bytes: Vec<u8>) {
    let compressed = bytes.capacity() < 512 * 512 * 2;
    let decoded = decode_image(&bytes).unwrap();
    let raw = decoded.data.clone();
    let id = insert_decoded(decoded, bytes);
    let ver = bitmap_version(id).unwrap();
    assert_eq!(with_bitmap_upload(id, |_| Err::<(), _>("invalid dst")), Some(Err("invalid dst")));
    let resident = || registry::SURFACES.with_borrow(|s| s[&id].resident());
    assert_eq!(resident(), raw.len());
    for round in 0..3 {
        assert_eq!(with_bitmap_upload(id, |b| {
            assert_eq!((b.width, b.height, b.stride, b.version), (512, 512, 2048, ver));
            assert_eq!(b.data, raw);
            Ok::<_, ()>(true)
        }), Some(Ok(true)));
        // (The upload lets the decoded pixels go. Read again, below, they are decoded once and stay.)
        assert_eq!(resident(), if compressed && round == 0 { 0 } else { raw.len() });
        assert_eq!(bitmap_version(id), Some(ver));
        assert_eq!(registry::snapshot(id).unwrap().peek_pixels().unwrap().bytes().unwrap(), raw);
        assert_eq!(with_bitmap(id, |b| b.data == raw), Some(true));
        registry::SURFACES.with_borrow(|s| assert_eq!(s[&id].pixels(), raw));
    }
    registry::release(id);
    assert_eq!(with_bitmap(id, |_| true), None);
    assert_eq!(bitmap_version(id), None);
}

#[test]
fn canvases_and_raw_bitmaps_stay_resident() {
    let pixels = vec![255; 512 * 512 * 4];
    for id in [registry::create_canvas(512, 512), insert_image(threert_canvas2d_core::Decoded { width: 512, height: 512, data: pixels.clone() })] {
        let before = with_bitmap(id, |b| b.data.to_vec()).unwrap();
        with_bitmap_upload(id, |_| Ok::<_, ()>(())).unwrap().unwrap();
        assert_eq!(with_bitmap(id, |b| b.data.to_vec()), Some(before));
        registry::release(id);
    }
}
