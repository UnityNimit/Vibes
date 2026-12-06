/// Exact SVG Signed Distance Field (SDF) generator built in Rust from `website/logo.svg`.
/// Converts the cubic Bezier ribbon `<path>` into a closed polygon in normalized `[0, 1]`
/// coordinates and precomputes a bilinear-interpolable `(distance, nx, ny)` grid for 120Hz physics.

const LOGO_SVG: &str = include_str!("../../website/logo.svg");

pub const SDF_GRID_RES: usize = 128;
pub const SDF_MIN_NORM: f32 = -0.18;
pub const SDF_MAX_NORM: f32 = 1.18;
pub const SDF_SPAN: f32 = SDF_MAX_NORM - SDF_MIN_NORM;

#[derive(Clone, Copy, Debug)]
struct Vec2 {
    x: f32,
    y: f32,
}

#[derive(Clone, Debug)]
pub struct SvgShapeSdf {
    /// Flattened `(distance, nx, ny)` triples for `SDF_GRID_RES * SDF_GRID_RES` texels.
    pub data: Vec<f32>,
}

fn extract_attr<'a>(src: &'a str, key: &str) -> Option<&'a str> {
    let idx = src.find(key)?;
    let rest = &src[idx + key.len()..];
    let quote = rest.chars().next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let inner = &rest[1..];
    let end = inner.find(quote)?;
    Some(&inner[..end])
}

fn parse_group_transform(svg: &str) -> (f32, f32, f32) {
    let mut tx = 0.0_f32;
    let mut ty = 0.0_f32;
    let mut scale = 1.0_f32;
    if let Some(tr) = extract_attr(svg, "transform=") {
        if let Some(t_idx) = tr.find("translate(") {
            let sub = &tr[t_idx + "translate(".len()..];
            if let Some(end) = sub.find(')') {
                let nums: Vec<f32> = sub[..end]
                    .split(|c: char| c == ',' || c.is_whitespace())
                    .filter(|s| !s.is_empty())
                    .filter_map(|s| s.parse::<f32>().ok())
                    .collect();
                if let Some(&x) = nums.first() {
                    tx = x;
                }
                if let Some(&y) = nums.get(1) {
                    ty = y;
                }
            }
        }
        if let Some(s_idx) = tr.find("scale(") {
            let sub = &tr[s_idx + "scale(".len()..];
            if let Some(end) = sub.find(')') {
                if let Ok(s) = sub[..end].trim().parse::<f32>() {
                    scale = s;
                }
            }
        }
    }
    (tx, ty, scale)
}

#[derive(Debug)]
enum Token {
    Cmd(char),
    Num(f32),
}

fn tokenize_path(d: &str) -> Vec<Token> {
    let mut tokens = Vec::new();
    let bytes = d.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i] as char;
        if ch.is_whitespace() || ch == ',' {
            i += 1;
            continue;
        }
        if ch.is_ascii_alphabetic() {
            tokens.push(Token::Cmd(ch));
            i += 1;
            continue;
        }
        let start = i;
        if ch == '-' || ch == '+' {
            i += 1;
        }
        while i < bytes.len() {
            let b = bytes[i] as char;
            if b.is_ascii_digit() || b == '.' {
                i += 1;
            } else if (b == 'e' || b == 'E') && i + 1 < bytes.len() {
                i += 1;
                if i < bytes.len() && (bytes[i] as char == '+' || bytes[i] as char == '-') {
                    i += 1;
                }
            } else {
                break;
            }
        }
        if let Ok(num) = d[start..i].parse::<f32>() {
            tokens.push(Token::Num(num));
        } else {
            i += 1;
        }
    }
    tokens
}

fn flatten_cubic(p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, steps: usize, out: &mut Vec<Vec2>) {
    for step in 1..=steps {
        let t = (step as f32) / (steps as f32);
        let mt = 1.0 - t;
        let x = mt * mt * mt * p0.x
            + 3.0 * mt * mt * t * p1.x
            + 3.0 * mt * t * t * p2.x
            + t * t * t * p3.x;
        let y = mt * mt * mt * p0.y
            + 3.0 * mt * mt * t * p1.y
            + 3.0 * mt * t * t * p2.y
            + t * t * t * p3.y;
        out.push(Vec2 { x, y });
    }
}

fn parse_logo_polygons() -> Vec<Vec<Vec2>> {
    let (tx, ty, scale) = parse_group_transform(LOGO_SVG);
    let view_size = 512.0_f32;
    let map_pt = |x: f32, y: f32| Vec2 {
        x: (tx + scale * x) / view_size,
        y: (ty + scale * y) / view_size,
    };

    let d = extract_attr(LOGO_SVG, " d=").unwrap_or("");
    let tokens = tokenize_path(d);
    let mut contours: Vec<Vec<Vec2>> = Vec::new();
    let mut current: Vec<Vec2> = Vec::new();

    let mut idx = 0;
    let mut cmd = 'M';
    let mut cur = Vec2 { x: 0.0, y: 0.0 };
    let mut start = Vec2 { x: 0.0, y: 0.0 };

    while idx < tokens.len() {
        if let Token::Cmd(c) = tokens[idx] {
            cmd = c;
            idx += 1;
            if cmd == 'Z' || cmd == 'z' {
                if current.len() >= 3 {
                    contours.push(std::mem::take(&mut current));
                } else {
                    current.clear();
                }
                cur = start;
                continue;
            }
        }
        let next_num = |i: &mut usize| -> Option<f32> {
            match tokens.get(*i) {
                Some(Token::Num(v)) => {
                    *i += 1;
                    Some(*v)
                }
                _ => None,
            }
        };
        match cmd {
            'M' | 'L' => {
                if let (Some(x), Some(y)) = (next_num(&mut idx), next_num(&mut idx)) {
                    let pt = map_pt(x, y);
                    if cmd == 'M' {
                        if current.len() >= 3 {
                            contours.push(std::mem::take(&mut current));
                        } else {
                            current.clear();
                        }
                        start = pt;
                        cmd = 'L';
                    }
                    cur = pt;
                    current.push(pt);
                } else {
                    break;
                }
            }
            'C' => {
                if let (Some(x1), Some(y1), Some(x2), Some(y2), Some(x3), Some(y3)) = (
                    next_num(&mut idx),
                    next_num(&mut idx),
                    next_num(&mut idx),
                    next_num(&mut idx),
                    next_num(&mut idx),
                    next_num(&mut idx),
                ) {
                    let p1 = map_pt(x1, y1);
                    let p2 = map_pt(x2, y2);
                    let p3 = map_pt(x3, y3);
                    flatten_cubic(cur, p1, p2, p3, 5, &mut current);
                    cur = p3;
                } else {
                    break;
                }
            }
            _ => {
                idx += 1;
            }
        }
    }
    if current.len() >= 3 {
        contours.push(current);
    }
    contours
}

fn dist_to_segment(p: Vec2, a: Vec2, b: Vec2) -> f32 {
    let abx = b.x - a.x;
    let aby = b.y - a.y;
    let len2 = abx * abx + aby * aby;
    if len2 <= 1e-12 {
        return ((p.x - a.x).powi(2) + (p.y - a.y).powi(2)).sqrt();
    }
    let t = (((p.x - a.x) * abx + (p.y - a.y) * aby) / len2).clamp(0.0, 1.0);
    let proj_x = a.x + t * abx;
    let proj_y = a.y + t * aby;
    ((p.x - proj_x).powi(2) + (p.y - proj_y).powi(2)).sqrt()
}

fn point_in_contours(p: Vec2, contours: &[Vec<Vec2>]) -> bool {
    let mut inside = false;
    for poly in contours {
        let n = poly.len();
        if n < 3 {
            continue;
        }
        let mut j = n - 1;
        for i in 0..n {
            let vi = poly[i];
            let vj = poly[j];
            if ((vi.y > p.y) != (vj.y > p.y))
                && (p.x < (vj.x - vi.x) * (p.y - vi.y) / (vj.y - vi.y + 1e-12) + vi.x)
            {
                inside = !inside;
            }
            j = i;
        }
    }
    inside
}

impl SvgShapeSdf {
    pub fn build_logo() -> Self {
        let contours = parse_logo_polygons();
        let n = SDF_GRID_RES;
        let mut dists = vec![0.0_f32; n * n];
        let step = SDF_SPAN / ((n - 1) as f32);

        for gy in 0..n {
            let y = SDF_MIN_NORM + (gy as f32) * step;
            for gx in 0..n {
                let x = SDF_MIN_NORM + (gx as f32) * step;
                let p = Vec2 { x, y };
                let mut best = f32::MAX;
                for poly in &contours {
                    if poly.len() < 2 {
                        continue;
                    }
                    for i in 0..poly.len() {
                        let a = poly[i];
                        let b = poly[(i + 1) % poly.len()];
                        let d = dist_to_segment(p, a, b);
                        if d < best {
                            best = d;
                        }
                    }
                }
                let sign = if point_in_contours(p, &contours) { -1.0 } else { 1.0 };
                dists[gy * n + gx] = sign * best;
            }
        }

        // Precompute finite-difference gradients for silky-smooth C1 normals
        let mut data = vec![0.0_f32; n * n * 3];
        for gy in 0..n {
            let ym = gy.saturating_sub(1);
            let yp = (gy + 1).min(n - 1);
            let dy_span = ((yp - ym) as f32).max(1.0) * step;
            for gx in 0..n {
                let xm = gx.saturating_sub(1);
                let xp = (gx + 1).min(n - 1);
                let dx_span = ((xp - xm) as f32).max(1.0) * step;

                let d = dists[gy * n + gx];
                let gx_val = (dists[gy * n + xp] - dists[gy * n + xm]) / dx_span;
                let gy_val = (dists[yp * n + gx] - dists[ym * n + gx]) / dy_span;
                let len = (gx_val * gx_val + gy_val * gy_val).sqrt();
                let (nx, ny) = if len > 1e-6 {
                    (gx_val / len, gy_val / len)
                } else {
                    let cx = (SDF_MIN_NORM + (gx as f32) * step) - 0.5;
                    let cy = (SDF_MIN_NORM + (gy as f32) * step) - 0.5;
                    let cl = (cx * cx + cy * cy).sqrt().max(1e-5);
                    (cx / cl, cy / cl)
                };

                let o = (gy * n + gx) * 3;
                data[o] = d;
                data[o + 1] = nx;
                data[o + 2] = ny;
            }
        }

        Self { data }
    }

    /// Samples signed distance (in normalized SVG `[0..1]` space) and outward normal `(nx, ny)`.
    pub fn sample_norm(&self, norm_x: f32, norm_y: f32) -> (f32, f32, f32) {
        let clamped_x = norm_x.clamp(SDF_MIN_NORM, SDF_MAX_NORM);
        let clamped_y = norm_y.clamp(SDF_MIN_NORM, SDF_MAX_NORM);
        let extra_dx = norm_x - clamped_x;
        let extra_dy = norm_y - clamped_y;
        let extra = (extra_dx * extra_dx + extra_dy * extra_dy).sqrt();

        let fx = ((clamped_x - SDF_MIN_NORM) / SDF_SPAN) * ((SDF_GRID_RES - 1) as f32);
        let fy = ((clamped_y - SDF_MIN_NORM) / SDF_SPAN) * ((SDF_GRID_RES - 1) as f32);

        let x0 = (fx.floor() as usize).min(SDF_GRID_RES - 2);
        let y0 = (fy.floor() as usize).min(SDF_GRID_RES - 2);
        let tx = fx - (x0 as f32);
        let ty = fy - (y0 as f32);

        let fetch = |x: usize, y: usize| -> (f32, f32, f32) {
            let o = (y * SDF_GRID_RES + x) * 3;
            (self.data[o], self.data[o + 1], self.data[o + 2])
        };

        let (d00, nx00, ny00) = fetch(x0, y0);
        let (d10, nx10, ny10) = fetch(x0 + 1, y0);
        let (d01, nx01, ny01) = fetch(x0, y0 + 1);
        let (d11, nx11, ny11) = fetch(x0 + 1, y0 + 1);

        let bilerp = |a: f32, b: f32, c: f32, d: f32| -> f32 {
            let top = a * (1.0 - tx) + b * tx;
            let bot = c * (1.0 - tx) + d * tx;
            top * (1.0 - ty) + bot * ty
        };

        let d = bilerp(d00, d10, d01, d11);
        let mut nx = bilerp(nx00, nx10, nx01, nx11);
        let mut ny = bilerp(ny00, ny10, ny01, ny11);
        if extra > 1e-4 {
            let ex = extra_dx / extra;
            let ey = extra_dy / extra;
            let blend = (extra * 6.0).min(1.0);
            nx = nx * (1.0 - blend) + ex * blend;
            ny = ny * (1.0 - blend) + ey * blend;
        }
        let len = (nx * nx + ny * ny).sqrt().max(1e-5);
        (d + extra, nx / len, ny / len)
    }

    /// Samples signed distance in CSS pixels relative to an SVG element bounding box.
    pub fn sample_px(&self, x: f32, y: f32, left: f32, top: f32, size_px: f32) -> (f32, f32, f32) {
        let s = size_px.max(1.0);
        let (dn, nx, ny) = self.sample_norm((x - left) / s, (y - top) / s);
        (dn * s, nx, ny)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_real_logo_svg_and_distinguishes_ribbon_vs_outside() {
        let sdf = SvgShapeSdf::build_logo();
        // Top-left transparent corner `(0.05, 0.05)` is well outside the Vibes curve
        let (d_out, nx_o, ny_o) = sdf.sample_norm(0.05, 0.05);
        assert!(d_out > 0.05, "expected positive outside dist, got {}", d_out);
        assert!(((nx_o * nx_o + ny_o * ny_o).sqrt() - 1.0).abs() < 1e-3);

        // Inside the thick upper-right arc `(0.84, 0.45)` of the Vibes ribbon
        let (d_in, _, _) = sdf.sample_norm(0.84, 0.45);
        assert!(d_in < 0.0, "expected negative inside arc, got {}", d_in);

        // Inside the crescent cutout gap `(0.58, 0.50)` must be positive (outside the filled ribbon)
        let (d_gap, _, _) = sdf.sample_norm(0.58, 0.50);
        assert!(d_gap > 0.04, "expected positive inside crescent cutout gap, got {}", d_gap);

        // Inside the left arc `(0.15, 0.50)` must be negative (inside the filled ribbon)
        let (d_left, _, _) = sdf.sample_norm(0.15, 0.50);
        assert!(d_left < 0.0, "expected negative inside left ribbon arc, got {}", d_left);
    }
}
