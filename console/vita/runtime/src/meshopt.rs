//! Native ARMv7 Cortex-A9 `EXT_meshopt_compression` / `KHR_meshopt_compression` decoder.
//! Replaces WebAssembly `MeshoptDecoder` inside QuickJS with zero-copy native decompression.

#[inline(always)]
fn dezig_u32(v: u32) -> u32 {
    if (v & 1) != 0 {
        !(v >> 1)
    } else {
        v >> 1
    }
}

#[inline(always)]
fn read_leb128(source: &[u8], offs: &mut usize) -> Option<u32> {
    let mut n = 0u32;
    let mut shift = 0u32;
    loop {
        let b = *source.get(*offs)?;
        *offs += 1;
        n |= ((b & 0x7f) as u32) << shift;
        if b < 0x80 {
            return Some(n);
        }
        shift += 7;
        if shift >= 35 {
            return None;
        }
    }
}

pub fn decode_vertex_buffer(
    target: &mut [u8],
    element_count: usize,
    byte_stride: usize,
    source: &[u8],
    filter: Option<&str>,
) -> Result<(), &'static str> {
    if byte_stride == 0 || byte_stride > 256 || (byte_stride % 4) != 0 {
        return Err("invalid meshopt vertex stride");
    }
    if target.len() < element_count.saturating_mul(byte_stride) {
        return Err("meshopt target buffer too small");
    }
    let header = *source.first().ok_or("empty meshopt vertex buffer")?;
    if header != 0xa0 && header != 0xa1 {
        return Err("unsupported meshopt vertex version");
    }
    let version = (header & 0x0f) as usize;
    let max_block_elements = ((0x2000 / byte_stride) & !0x0f).min(0x100);
    if max_block_elements == 0 {
        return Err("invalid block elements");
    }

    let tail_size = if version == 0 {
        byte_stride
    } else {
        byte_stride + byte_stride / 4
    };
    let tail_padded = tail_size.max(if version == 0 { 32 } else { 24 });
    if source.len() < 1 + tail_padded {
        return Err("truncated meshopt vertex tail");
    }
    let tail_offs = source.len() - tail_size;
    let mut temp_data = [0u8; 256];
    temp_data[..byte_stride].copy_from_slice(&source[tail_offs..tail_offs + byte_stride]);
    let channels = if version == 0 {
        &[][..]
    } else {
        &source[tail_offs + byte_stride..tail_offs + tail_size]
    };

    const HEADER_MODES: [[u8; 4]; 3] = [
        [0, 2, 4, 8], // v0
        [0, 1, 2, 4], // v1 control 0
        [1, 2, 4, 8], // v1 control 1
    ];

    let mut deltas = vec![0u8; (max_block_elements + 16) * byte_stride];
    let mut src_offs = 1usize;

    let mut dst_elem_base = 0usize;
    while dst_elem_base < element_count {
        let block_elems = (element_count - dst_elem_base).min(max_block_elements);
        let group_count = (block_elems + 0x0f) >> 4;
        let header_bytes = (group_count + 0x03) >> 2;

        let control_offs = src_offs;
        if version != 0 {
            src_offs = src_offs
                .checked_add(byte_stride / 4)
                .ok_or("meshopt control overflow")?;
            if src_offs > source.len() {
                return Err("truncated meshopt control");
            }
        }

        let used_deltas = (group_count << 4) * byte_stride;
        deltas[..used_deltas].fill(0);

        for byte in 0..byte_stride {
            let delta_base = byte * block_elems;
            let control_mode = if version == 0 {
                0usize
            } else {
                ((source[control_offs + (byte >> 2)] >> ((byte & 3) << 1)) & 3) as usize
            };

            if control_mode == 2 {
                continue;
            } else if control_mode == 3 {
                if src_offs + block_elems > source.len() {
                    return Err("truncated meshopt raw block");
                }
                deltas[delta_base..delta_base + block_elems]
                    .copy_from_slice(&source[src_offs..src_offs + block_elems]);
                src_offs += block_elems;
                continue;
            }

            let header_bits_offs = src_offs;
            src_offs += header_bytes;
            if src_offs > source.len() {
                return Err("truncated meshopt group headers");
            }

            let mode_row = &HEADER_MODES[if version == 0 { 0 } else { control_mode + 1 }];
            for group in 0..group_count {
                let mode =
                    ((source[header_bits_offs + (group >> 2)] >> ((group & 3) << 1)) & 3) as usize;
                let mode_bits = mode_row[mode];
                let delta_offs = delta_base + (group << 4);

                match mode_bits {
                    0 => {}
                    1 => {
                        let src_base = src_offs;
                        src_offs += 2;
                        if src_offs > source.len() {
                            return Err("truncated meshopt 1-bit block");
                        }
                        for m in 0..16usize {
                            let shift = m & 7;
                            let mut d = (source[src_base + (m >> 3)] >> shift) & 1;
                            if d == 1 {
                                d = *source.get(src_offs).ok_or("truncated sentinel 1")?;
                                src_offs += 1;
                            }
                            if (group << 4) + m < block_elems {
                                deltas[delta_offs + m] = d;
                            }
                        }
                    }
                    2 => {
                        let src_base = src_offs;
                        src_offs += 4;
                        if src_offs > source.len() {
                            return Err("truncated meshopt 2-bit block");
                        }
                        for m in 0..16usize {
                            let shift = 6 - ((m & 3) << 1);
                            let mut d = (source[src_base + (m >> 2)] >> shift) & 3;
                            if d == 3 {
                                d = *source.get(src_offs).ok_or("truncated sentinel 2")?;
                                src_offs += 1;
                            }
                            if (group << 4) + m < block_elems {
                                deltas[delta_offs + m] = d;
                            }
                        }
                    }
                    4 => {
                        let src_base = src_offs;
                        src_offs += 8;
                        if src_offs > source.len() {
                            return Err("truncated meshopt 4-bit block");
                        }
                        for m in 0..16usize {
                            let shift = 4 - ((m & 1) << 2);
                            let mut d = (source[src_base + (m >> 1)] >> shift) & 0x0f;
                            if d == 0x0f {
                                d = *source.get(src_offs).ok_or("truncated sentinel 4")?;
                                src_offs += 1;
                            }
                            if (group << 4) + m < block_elems {
                                deltas[delta_offs + m] = d;
                            }
                        }
                    }
                    _ => {
                        if src_offs + 16 > source.len() {
                            return Err("truncated meshopt 8-bit block");
                        }
                        for m in 0..16usize {
                            let d = source[src_offs + m];
                            if (group << 4) + m < block_elems {
                                deltas[delta_offs + m] = d;
                            }
                        }
                        src_offs += 16;
                    }
                }
            }
        }

        for elem in 0..block_elems {
            let dst_elem = dst_elem_base + elem;
            let dst_row = dst_elem * byte_stride;
            let mut bg = 0usize;
            while bg < byte_stride {
                let ch_byte = if version == 0 { 0 } else { channels[bg >> 2] };
                let ch_mode = ch_byte & 3;
                match ch_mode {
                    0 => {
                        for b in bg..bg + 4 {
                            let d = dezig_u32(deltas[b * block_elems + elem] as u32) as u8;
                            let val = temp_data[b].wrapping_add(d);
                            temp_data[b] = val;
                            target[dst_row + b] = val;
                        }
                    }
                    1 => {
                        for b in (bg..bg + 4).step_by(2) {
                            let raw = (deltas[b * block_elems + elem] as u32)
                                | ((deltas[(b + 1) * block_elems + elem] as u32) << 8);
                            let d = dezig_u32(raw) as u16;
                            let prev = (temp_data[b] as u16) | ((temp_data[b + 1] as u16) << 8);
                            let val = prev.wrapping_add(d);
                            temp_data[b] = (val & 0xff) as u8;
                            temp_data[b + 1] = (val >> 8) as u8;
                            target[dst_row + b] = temp_data[b];
                            target[dst_row + b + 1] = temp_data[b + 1];
                        }
                    }
                    2 => {
                        let b = bg;
                        let delta = (deltas[b * block_elems + elem] as u32)
                            | ((deltas[(b + 1) * block_elems + elem] as u32) << 8)
                            | ((deltas[(b + 2) * block_elems + elem] as u32) << 16)
                            | ((deltas[(b + 3) * block_elems + elem] as u32) << 24);
                        let prev = (temp_data[b] as u32)
                            | ((temp_data[b + 1] as u32) << 8)
                            | ((temp_data[b + 2] as u32) << 16)
                            | ((temp_data[b + 3] as u32) << 24);
                        let rot = (ch_byte >> 4) as u32;
                        let rotated = delta.rotate_right(rot);
                        let val = prev ^ rotated;
                        let bytes = val.to_le_bytes();
                        temp_data[b..b + 4].copy_from_slice(&bytes);
                        target[dst_row + b..dst_row + b + 4].copy_from_slice(&bytes);
                    }
                    _ => return Err("invalid meshopt channel mode"),
                }
                bg += 4;
            }
        }

        dst_elem_base += max_block_elements;
    }

    match filter.unwrap_or("NONE") {
        "" | "NONE" => {}
        "OCTAHEDRAL" => apply_filter_octahedral(target, element_count, byte_stride)?,
        "QUATERNION" => apply_filter_quaternion(target, element_count, byte_stride)?,
        "EXPONENTIAL" => apply_filter_exponential(target, element_count, byte_stride)?,
        "COLOR" => apply_filter_color(target, element_count, byte_stride)?,
        _ => return Err("unknown meshopt filter"),
    }
    Ok(())
}

fn apply_filter_octahedral(
    target: &mut [u8],
    count: usize,
    stride: usize,
) -> Result<(), &'static str> {
    if stride == 4 {
        for i in 0..count {
            let base = i * 4;
            let one = (target[base + 2] as i8) as f32;
            let mut x = (target[base] as i8) as f32 / one;
            let mut y = (target[base + 1] as i8) as f32 / one;
            let z = 1.0 - x.abs() - y.abs();
            let t = (-z).max(0.0);
            x -= if x >= 0.0 { t } else { -t };
            y -= if y >= 0.0 { t } else { -t };
            let h = 127.0 / (x * x + y * y + z * z).sqrt().max(1e-12);
            target[base] = (x * h).round() as i8 as u8;
            target[base + 1] = (y * h).round() as i8 as u8;
            target[base + 2] = (z * h).round() as i8 as u8;
        }
    } else if stride == 8 {
        for i in 0..count {
            let base = i * 8;
            let rx = i16::from_le_bytes([target[base], target[base + 1]]) as f32;
            let ry = i16::from_le_bytes([target[base + 2], target[base + 3]]) as f32;
            let one = i16::from_le_bytes([target[base + 4], target[base + 5]]) as f32;
            let mut x = rx / one;
            let mut y = ry / one;
            let z = 1.0 - x.abs() - y.abs();
            let t = (-z).max(0.0);
            x -= if x >= 0.0 { t } else { -t };
            y -= if y >= 0.0 { t } else { -t };
            let h = 32767.0 / (x * x + y * y + z * z).sqrt().max(1e-12);
            let ox = ((x * h).round() as i16).to_le_bytes();
            let oy = ((y * h).round() as i16).to_le_bytes();
            let oz = ((z * h).round() as i16).to_le_bytes();
            target[base..base + 2].copy_from_slice(&ox);
            target[base + 2..base + 4].copy_from_slice(&oy);
            target[base + 4..base + 6].copy_from_slice(&oz);
        }
    } else {
        return Err("invalid octahedral stride");
    }
    Ok(())
}

fn apply_filter_quaternion(
    target: &mut [u8],
    count: usize,
    stride: usize,
) -> Result<(), &'static str> {
    if stride != 8 {
        return Err("invalid quaternion stride");
    }
    for i in 0..count {
        let base = i * 8;
        let d0 = i16::from_le_bytes([target[base], target[base + 1]]);
        let d1 = i16::from_le_bytes([target[base + 2], target[base + 3]]);
        let d2 = i16::from_le_bytes([target[base + 4], target[base + 5]]);
        let input_w = i16::from_le_bytes([target[base + 6], target[base + 7]]);
        let max_comp = (input_w & 3) as usize;
        let s = core::f32::consts::FRAC_1_SQRT_2 / ((input_w | 3) as f32);
        let x = (d0 as f32) * s;
        let y = (d1 as f32) * s;
        let z = (d2 as f32) * s;
        let w = (1.0 - x * x - y * y - z * z).max(0.0).sqrt();
        let mut out = [0i16; 4];
        out[(max_comp + 1) & 3] = (x * 32767.0).round() as i16;
        out[(max_comp + 2) & 3] = (y * 32767.0).round() as i16;
        out[(max_comp + 3) & 3] = (z * 32767.0).round() as i16;
        out[max_comp & 3] = (w * 32767.0).round() as i16;
        for c in 0..4 {
            let b = out[c].to_le_bytes();
            target[base + c * 2..base + c * 2 + 2].copy_from_slice(&b);
        }
    }
    Ok(())
}

fn apply_filter_exponential(
    target: &mut [u8],
    count: usize,
    stride: usize,
) -> Result<(), &'static str> {
    if (stride & 3) != 0 {
        return Err("invalid exponential stride");
    }
    let floats = (count * stride) / 4;
    for i in 0..floats {
        let base = i * 4;
        let v = i32::from_le_bytes([
            target[base],
            target[base + 1],
            target[base + 2],
            target[base + 3],
        ]);
        let exp = v >> 24;
        let mantissa = (v << 8) >> 8;
        let f = (mantissa as f32) * 2.0f32.powi(exp);
        target[base..base + 4].copy_from_slice(&f.to_le_bytes());
    }
    Ok(())
}

fn apply_filter_color(
    target: &mut [u8],
    count: usize,
    stride: usize,
) -> Result<(), &'static str> {
    if stride == 4 {
        for i in 0..count {
            let base = i * 4;
            let y = target[base] as i32;
            let co = (target[base + 1] as i8) as i32;
            let cg = (target[base + 2] as i8) as i32;
            let alpha_in = target[base + 3] as u32;
            if alpha_in == 0 {
                continue;
            }
            let alpha_bit = 31 - alpha_in.leading_zeros();
            let as_max = (1i32 << (alpha_bit + 1)) - 1;
            let r = y + co - cg;
            let g = y + cg;
            let b = y - co - cg;
            let mut a = (alpha_in as i32) & (as_max >> 1);
            a = (a << 1) | (a & 1);
            let ss = 255.0 / (as_max as f32);
            target[base] = ((r as f32) * ss).round().clamp(0.0, 255.0) as u8;
            target[base + 1] = ((g as f32) * ss).round().clamp(0.0, 255.0) as u8;
            target[base + 2] = ((b as f32) * ss).round().clamp(0.0, 255.0) as u8;
            target[base + 3] = ((a as f32) * ss).round().clamp(0.0, 255.0) as u8;
        }
    } else if stride == 8 {
        for i in 0..count {
            let base = i * 8;
            let y = u16::from_le_bytes([target[base], target[base + 1]]) as i32;
            let co = i16::from_le_bytes([target[base + 2], target[base + 3]]) as i32;
            let cg = i16::from_le_bytes([target[base + 4], target[base + 5]]) as i32;
            let alpha_in = u16::from_le_bytes([target[base + 6], target[base + 7]]) as u32;
            if alpha_in == 0 {
                continue;
            }
            let alpha_bit = 31 - alpha_in.leading_zeros();
            let as_max = (1i32 << (alpha_bit + 1)) - 1;
            let r = y + co - cg;
            let g = y + cg;
            let b = y - co - cg;
            let mut a = (alpha_in as i32) & (as_max >> 1);
            a = (a << 1) | (a & 1);
            let ss = 65535.0 / (as_max as f32);
            let or = (((r as f32) * ss).round().clamp(0.0, 65535.0) as u16).to_le_bytes();
            let og = (((g as f32) * ss).round().clamp(0.0, 65535.0) as u16).to_le_bytes();
            let ob = (((b as f32) * ss).round().clamp(0.0, 65535.0) as u16).to_le_bytes();
            let oa = (((a as f32) * ss).round().clamp(0.0, 65535.0) as u16).to_le_bytes();
            target[base..base + 2].copy_from_slice(&or);
            target[base + 2..base + 4].copy_from_slice(&og);
            target[base + 4..base + 6].copy_from_slice(&ob);
            target[base + 6..base + 8].copy_from_slice(&oa);
        }
    } else {
        return Err("invalid color stride");
    }
    Ok(())
}

#[inline(always)]
fn push_vertex(fifo: &mut [u32; 16], v: u32) {
    fifo.copy_within(0..15, 1);
    fifo[0] = v;
}

#[inline(always)]
fn push_edge(fifo: &mut [[u32; 2]; 16], a: u32, b: u32) {
    // Reference pushes b then a into flat u32[32], so fifo[0] = [a, b].
    fifo.copy_within(0..15, 1);
    fifo[0] = [a, b];
}

#[inline(always)]
fn write_index(target: &mut [u8], idx: usize, stride: usize, val: u32) {
    if stride == 2 {
        let b = (val as u16).to_le_bytes();
        let off = idx * 2;
        target[off] = b[0];
        target[off + 1] = b[1];
    } else {
        let b = val.to_le_bytes();
        let off = idx * 4;
        target[off..off + 4].copy_from_slice(&b);
    }
}

pub fn decode_index_buffer(
    target: &mut [u8],
    count: usize,
    byte_stride: usize,
    source: &[u8],
) -> Result<(), &'static str> {
    if source.first().copied() != Some(0xe1) {
        return Err("unsupported meshopt index version");
    }
    if count % 3 != 0 || (byte_stride != 2 && byte_stride != 4) {
        return Err("invalid meshopt index count/stride");
    }
    if target.len() < count.saturating_mul(byte_stride) {
        return Err("meshopt index target too small");
    }
    let tri_count = count / 3;
    if source.len() < 1 + tri_count + 16 {
        return Err("truncated meshopt index buffer");
    }
    let mut code_offs = 1usize;
    let mut data_offs = 1 + tri_count;
    let codeaux_offs = source.len() - 16;

    let mut next = 0u32;
    let mut last = 0u32;
    let mut edge_fifo = [[0u32; 2]; 16];
    let mut vert_fifo = [0u32; 16];

    let mut dst_idx = 0usize;
    for _ in 0..tri_count {
        let code = source[code_offs];
        code_offs += 1;
        let b0 = (code >> 4) as usize;
        let b1 = (code & 0x0f) as usize;

        if b0 < 0x0f {
            let [a, b] = edge_fifo[b0];
            let c = if b1 == 0 {
                let v = next;
                next = next.wrapping_add(1);
                push_vertex(&mut vert_fifo, v);
                v
            } else if b1 < 0x0d {
                vert_fifo[b1]
            } else if b1 == 0x0d {
                last = last.wrapping_sub(1);
                push_vertex(&mut vert_fifo, last);
                last
            } else if b1 == 0x0e {
                last = last.wrapping_add(1);
                push_vertex(&mut vert_fifo, last);
                last
            } else {
                let v = read_leb128(source, &mut data_offs).ok_or("truncated index varint")?;
                last = last.wrapping_add(dezig_u32(v));
                push_vertex(&mut vert_fifo, last);
                last
            };

            push_edge(&mut edge_fifo, c, b);
            push_edge(&mut edge_fifo, a, c);

            write_index(target, dst_idx, byte_stride, a);
            write_index(target, dst_idx + 1, byte_stride, b);
            write_index(target, dst_idx + 2, byte_stride, c);
            dst_idx += 3;
        } else {
            let (a, b, c) = if b1 < 0x0e {
                let e = source[codeaux_offs + b1];
                let z = (e >> 4) as usize;
                let w = (e & 0x0f) as usize;
                let a = next;
                next = next.wrapping_add(1);
                let b = if z == 0 {
                    let v = next;
                    next = next.wrapping_add(1);
                    v
                } else {
                    vert_fifo[z - 1]
                };
                let c = if w == 0 {
                    let v = next;
                    next = next.wrapping_add(1);
                    v
                } else {
                    vert_fifo[w - 1]
                };
                push_vertex(&mut vert_fifo, a);
                if z == 0 {
                    push_vertex(&mut vert_fifo, b);
                }
                if w == 0 {
                    push_vertex(&mut vert_fifo, c);
                }
                (a, b, c)
            } else {
                let e = *source.get(data_offs).ok_or("truncated index extra")?;
                data_offs += 1;
                if e == 0 {
                    next = 0;
                }
                let z = (e >> 4) as usize;
                let w = (e & 0x0f) as usize;
                let a = if b1 == 0x0e {
                    let v = next;
                    next = next.wrapping_add(1);
                    v
                } else {
                    let v = read_leb128(source, &mut data_offs).ok_or("truncated varint a")?;
                    last = last.wrapping_add(dezig_u32(v));
                    last
                };
                let b = if z == 0 {
                    let v = next;
                    next = next.wrapping_add(1);
                    v
                } else if z == 0x0f {
                    let v = read_leb128(source, &mut data_offs).ok_or("truncated varint b")?;
                    last = last.wrapping_add(dezig_u32(v));
                    last
                } else {
                    vert_fifo[z - 1]
                };
                let c = if w == 0 {
                    let v = next;
                    next = next.wrapping_add(1);
                    v
                } else if w == 0x0f {
                    let v = read_leb128(source, &mut data_offs).ok_or("truncated varint c")?;
                    last = last.wrapping_add(dezig_u32(v));
                    last
                } else {
                    vert_fifo[w - 1]
                };
                push_vertex(&mut vert_fifo, a);
                if z == 0 || z == 0x0f {
                    push_vertex(&mut vert_fifo, b);
                }
                if w == 0 || w == 0x0f {
                    push_vertex(&mut vert_fifo, c);
                }
                (a, b, c)
            };

            push_edge(&mut edge_fifo, b, a);
            push_edge(&mut edge_fifo, c, b);
            push_edge(&mut edge_fifo, a, c);

            write_index(target, dst_idx, byte_stride, a);
            write_index(target, dst_idx + 1, byte_stride, b);
            write_index(target, dst_idx + 2, byte_stride, c);
            dst_idx += 3;
        }
    }
    Ok(())
}

pub fn decode_index_sequence(
    target: &mut [u8],
    count: usize,
    byte_stride: usize,
    source: &[u8],
) -> Result<(), &'static str> {
    if source.first().copied() != Some(0xd1) {
        return Err("unsupported meshopt sequence version");
    }
    if byte_stride != 2 && byte_stride != 4 {
        return Err("invalid meshopt sequence stride");
    }
    if target.len() < count.saturating_mul(byte_stride) {
        return Err("meshopt sequence target too small");
    }
    let mut data_offs = 1usize;
    let mut last = [0u32; 2];
    for i in 0..count {
        let v = read_leb128(source, &mut data_offs).ok_or("truncated sequence varint")?;
        let b = (v & 1) as usize;
        let delta = dezig_u32(v >> 1);
        last[b] = last[b].wrapping_add(delta);
        write_index(target, i, byte_stride, last[b]);
    }
    Ok(())
}

pub fn decode_gltf_buffer(
    target: &mut [u8],
    count: usize,
    byte_stride: usize,
    source: &[u8],
    mode: &str,
    filter: Option<&str>,
) -> Result<(), &'static str> {
    match mode {
        "ATTRIBUTES" => decode_vertex_buffer(target, count, byte_stride, source, filter),
        "TRIANGLES" => decode_index_buffer(target, count, byte_stride, source),
        "INDICES" => decode_index_sequence(target, count, byte_stride, source),
        _ => Err("unknown meshopt mode"),
    }
}
