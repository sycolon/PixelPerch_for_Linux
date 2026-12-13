//! The "Calm" wallpapers: a sky, a sun and layers of hills, drawn here instead of
//! downloaded, so the Wallpapers tab has something to show with no network.
//!
//! `render(variant, width, height)` gives RGB bytes; `png` encodes them. The same
//! variant always gives the same picture.

pub const COUNT: usize = 8;

struct Palette {
    sky_top: [f32; 3],
    sky_low: [f32; 3],
    sun: [f32; 3],
    /// hills from the farthest to the nearest
    hills: [[f32; 3]; 4],
    /// sun position and size: x and y as a fraction of the picture, radius as a fraction of its height
    sun_at: (f32, f32, f32),
    stars: bool,
}

const fn rgb(hex: u32) -> [f32; 3] {
    [((hex >> 16) & 255) as f32, ((hex >> 8) & 255) as f32, (hex & 255) as f32]
}

fn palette(variant: usize) -> Palette {
    match variant % COUNT {
        0 => Palette {
            sky_top: rgb(0x4b3a73), sky_low: rgb(0xe9907f), sun: rgb(0xffe9b0),
            hills: [rgb(0xb06b78), rgb(0x8d5a6e), rgb(0x654262), rgb(0x3d2f55)],
            sun_at: (0.30, 0.40, 0.075), stars: false,
        },
        1 => Palette {
            sky_top: rgb(0x120e2a), sky_low: rgb(0x38336e), sun: rgb(0xe9e8ff),
            hills: [rgb(0x3c3875), rgb(0x2a2656), rgb(0x1f1b47), rgb(0x141230)],
            sun_at: (0.33, 0.33, 0.07), stars: true,
        },
        2 => Palette {
            sky_top: rgb(0x78b5a0), sky_low: rgb(0xeaf1dc), sun: rgb(0xffffff),
            hills: [rgb(0x8fb99a), rgb(0x6aa07a), rgb(0x4d8760), rgb(0x2f6a4a)],
            sun_at: (0.30, 0.34, 0.07), stars: false,
        },
        3 => Palette {
            sky_top: rgb(0x2a5f86), sky_low: rgb(0x9ad0c8), sun: rgb(0xfff6d2),
            hills: [rgb(0x6fb0b0), rgb(0x4a8f93), rgb(0x2f6f77), rgb(0x1d4f55)],
            sun_at: (0.28, 0.40, 0.07), stars: false,
        },
        4 => Palette {
            sky_top: rgb(0xef6f4c), sky_low: rgb(0xf9c48e), sun: rgb(0xfff3c9),
            hills: [rgb(0xd49a66), rgb(0xb86f50), rgb(0x8f4540), rgb(0x642a30)],
            sun_at: (0.32, 0.42, 0.08), stars: false,
        },
        5 => Palette {
            sky_top: rgb(0x8a5cae), sky_low: rgb(0xf3bcdc), sun: rgb(0xffe8f2),
            hills: [rgb(0xb07fb0), rgb(0x8a5f8a), rgb(0x6a4570), rgb(0x432c55)],
            sun_at: (0.30, 0.36, 0.07), stars: false,
        },
        6 => Palette {
            sky_top: rgb(0x8da3bb), sky_low: rgb(0xeaf0f3), sun: rgb(0xfdfdf5),
            hills: [rgb(0xb5c5d3), rgb(0x9fb2c4), rgb(0x7c93a9), rgb(0x556c85)],
            sun_at: (0.30, 0.36, 0.065), stars: false,
        },
        _ => Palette {
            sky_top: rgb(0x2a2860), sky_low: rgb(0xf4a67f), sun: rgb(0xffdba3),
            hills: [rgb(0x9c6490), rgb(0x6b4a7a), rgb(0x4b3566), rgb(0x2d2045)],
            sun_at: (0.30, 0.45, 0.075), stars: false,
        },
    }
}

fn mix(a: [f32; 3], b: [f32; 3], t: f32) -> [f32; 3] {
    let t = t.clamp(0.0, 1.0);
    [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

fn smooth(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// A number between 0 and 1 that is always the same for the same input.
fn hash(a: u32, b: u32) -> f32 {
    let mut h = a.wrapping_mul(0x9E37_79B1) ^ b.wrapping_mul(0x85EB_CA77) ^ 0xC2B2_AE3D;
    h ^= h >> 15;
    h = h.wrapping_mul(0x2C1B_3C6D);
    h ^= h >> 12;
    h = h.wrapping_mul(0x297A_2D39);
    h ^= h >> 15;
    (h & 0x00FF_FFFF) as f32 / 16_777_216.0
}

/// The top edge of a hill layer (as a fraction of the height) at x (a fraction of the width).
fn ridge(variant: usize, layer: usize, x: f32) -> f32 {
    let seed = (variant * 7 + layer * 13) as u32;
    let base = 0.60 + layer as f32 * 0.115;
    let big = 0.072 / (1.0 + layer as f32 * 0.40);
    let mut y = base;
    for (i, (freq, amp)) in [(1.0_f32, 1.0_f32), (2.3, 0.5), (4.9, 0.22)].into_iter().enumerate() {
        let phase = hash(seed, i as u32 + 1) * std::f32::consts::TAU;
        y += big * amp * (x * freq * std::f32::consts::TAU * 0.5 + phase).sin();
    }
    y
}

/// RGB bytes, `width * height * 3` of them.
pub fn render(variant: usize, width: u32, height: u32) -> Vec<u8> {
    let variant = variant % COUNT;
    let p = palette(variant);
    let (w, h) = (width as usize, height as usize);
    let mut out = vec![0u8; w * h * 3];
    let aspect = width as f32 / height as f32;
    for y in 0..h {
        let fy = (y as f32 + 0.5) / h as f32;
        for x in 0..w {
            let fx = (x as f32 + 0.5) / w as f32;
            // the sky, warmer towards the horizon
            let mut c = mix(p.sky_top, p.sky_low, smooth(0.0, 0.78, fy).powf(1.1));
            // the sun's glow, then the sun
            let dx = (fx - p.sun_at.0) * aspect;
            let dy = fy - p.sun_at.1;
            let d = (dx * dx + dy * dy).sqrt();
            let glow = (1.0 - smooth(0.0, 0.55, d)).powi(2) * 0.42;
            c = mix(c, p.sun, glow);
            let edge = 1.5 / h as f32;
            c = mix(c, p.sun, 1.0 - smooth(p.sun_at.2 - edge, p.sun_at.2 + edge, d));
            if p.stars && fy < 0.55 {
                // one possible star per cell, at a fixed spot in it, a soft dot
                let cell = (h as f32 / 36.0).max(4.0);
                let (cx, cy) = ((x as f32 / cell).floor(), (y as f32 / cell).floor());
                let (ci, cj) = (cx as u32, cy as u32);
                if hash(ci, cj) > 0.82 {
                    let sx = (cx + 0.2 + 0.6 * hash(ci + 7, cj)) * cell;
                    let sy = (cy + 0.2 + 0.6 * hash(ci, cj + 7)) * cell;
                    let dist = ((x as f32 + 0.5 - sx).powi(2) + (y as f32 + 0.5 - sy).powi(2)).sqrt();
                    let radius = (h as f32 / 700.0).max(0.7) * (0.6 + 0.8 * hash(ci + 3, cj + 3));
                    let bright = (1.0 - smooth(radius * 0.5, radius * 1.4, dist)) * (0.35 + 0.65 * hash(ci + 11, cj + 5));
                    c = mix(c, [255.0, 255.0, 255.0], bright * (1.0 - fy / 0.55));
                }
            }
            // the hills: each covers what is behind it; far ones fade into the haze
            for layer in 0..4 {
                let top = ridge(variant, layer, fx);
                let cover = smooth(-1.5 / h as f32, 1.5 / h as f32, fy - top);
                if cover > 0.0 {
                    let mut hill = p.hills[layer];
                    // a little lighter at the crest, darker lower down
                    let depth = ((fy - top) / 0.25).clamp(0.0, 1.0);
                    hill = mix(hill, [hill[0] * 0.78, hill[1] * 0.78, hill[2] * 0.82], depth);
                    c = mix(c, hill, cover);
                }
            }
            // a hair of noise so the gradients do not show bands
            let n = (hash(x as u32, y as u32 ^ 0xA5A5) - 0.5) * 1.6;
            let i = (y * w + x) * 3;
            for k in 0..3 {
                out[i + k] = (c[k] + n).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    out
}

/// The picture as a PNG file's bytes.
pub fn png(variant: usize, width: u32, height: u32) -> Result<Vec<u8>, String> {
    let data = render(variant, width, height);
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer.write_image_data(&data).map_err(|e| e.to_string())?;
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_variant_same_picture() {
        assert_eq!(render(2, 64, 36), render(2, 64, 36));
    }

    #[test]
    fn variants_differ_and_wrap() {
        assert_ne!(render(0, 64, 36), render(1, 64, 36));
        assert_eq!(render(0, 64, 36), render(COUNT, 64, 36));
    }

    #[test]
    fn right_size_and_valid_png() {
        assert_eq!(render(3, 40, 30).len(), 40 * 30 * 3);
        let bytes = png(4, 80, 45).unwrap();
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
        let decoder = png::Decoder::new(bytes.as_slice());
        let reader = decoder.read_info().unwrap();
        assert_eq!((reader.info().width, reader.info().height), (80, 45));
    }

    #[test]
    fn night_is_darker_than_meadow() {
        let mean = |v: &[u8]| v.iter().map(|b| *b as u64).sum::<u64>() / v.len() as u64;
        assert!(mean(&render(1, 64, 36)) < mean(&render(2, 64, 36)));
    }
}
