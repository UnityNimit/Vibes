use std::f64::consts::PI;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum EasingKind {
    Linear = 0,
    EaseOut = 1,
    Expo = 2,
    Spring = 3,
}

impl EasingKind {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Linear,
            2 => Self::Expo,
            3 => Self::Spring,
            _ => Self::EaseOut,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum CountMode {
    Count = 0,
    Roll = 1,
}

impl CountMode {
    pub fn from_u8(v: u8) -> Self {
        if v == 1 { Self::Roll } else { Self::Count }
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct SpringParams {
    zeta: f64,
    natural: f64,
    damped: f64,
    residual: f64,
}

impl SpringParams {
    fn from_overshoot(overshoot: f64) -> Self {
        let clamped = overshoot.clamp(0.001, 0.5);
        let log = clamped.ln();
        let zeta = -log / (PI * PI + log * log).sqrt();
        let damped = PI / 0.52;
        let natural = damped / (1.0 - zeta * zeta).sqrt();
        let eval_raw = |t: f64| -> f64 {
            1.0 - (-zeta * natural * t).exp()
                * ((damped * t).cos() + ((zeta * natural) / damped) * (damped * t).sin())
        };
        let residual = 1.0 - eval_raw(1.0);
        Self {
            zeta,
            natural,
            damped,
            residual,
        }
    }

    fn eval(&self, t: f64) -> f64 {
        if t >= 1.0 {
            return 1.0;
        }
        if t <= 0.0 {
            return 0.0;
        }
        let raw = 1.0
            - (-self.zeta * self.natural * t).exp()
                * ((self.damped * t).cos()
                    + ((self.zeta * self.natural) / self.damped) * (self.damped * t).sin());
        raw + self.residual * t * t * t
    }
}

/// Evaluates cubic-bezier(0.33, 1.0, 0.68, 1.0) (`easeOut`).
fn cubic_bezier_ease_out(x: f64) -> f64 {
    let x = x.clamp(0.0, 1.0);
    if x <= 0.0 {
        return 0.0;
    }
    if x >= 1.0 {
        return 1.0;
    }
    // P1=(0.33, 1.0), P2=(0.68, 1.0)
    let sample_x = |t: f64| -> f64 {
        let mt = 1.0 - t;
        3.0 * mt * mt * t * 0.33 + 3.0 * mt * t * t * 0.68 + t * t * t
    };
    let sample_dx = |t: f64| -> f64 {
        let mt = 1.0 - t;
        3.0 * mt * mt * 0.33 + 6.0 * mt * t * (0.68 - 0.33) + 3.0 * t * t * (1.0 - 0.68)
    };
    let sample_y = |t: f64| -> f64 {
        let mt = 1.0 - t;
        3.0 * mt * mt * t * 1.0 + 3.0 * mt * t * t * 1.0 + t * t * t
    };

    let mut lo = 0.0_f64;
    let mut hi = 1.0_f64;
    let mut t = x;
    for _ in 0..8 {
        let err = sample_x(t) - x;
        if err.abs() < 1e-6 {
            return sample_y(t);
        }
        if err < 0.0 {
            lo = t;
        } else {
            hi = t;
        }
        let d = sample_dx(t);
        if d.abs() > 1e-6 {
            let next = t - err / d;
            if next > lo && next < hi {
                t = next;
                continue;
            }
        }
        t = 0.5 * (lo + hi);
    }
    for _ in 0..8 {
        let err = sample_x(t) - x;
        if err.abs() < 1e-6 {
            break;
        }
        if err < 0.0 {
            lo = t;
        } else {
            hi = t;
        }
        t = 0.5 * (lo + hi);
    }
    sample_y(t)
}

fn eval_easing(kind: EasingKind, spring: Option<&SpringParams>, t: f64) -> f64 {
    let t = t.clamp(0.0, 1.0);
    match kind {
        EasingKind::Linear => t,
        EasingKind::EaseOut => cubic_bezier_ease_out(t),
        EasingKind::Expo => {
            if t >= 1.0 {
                1.0
            } else {
                (1.0 - 2.0_f64.powf(-10.0 * t)) / (1.0 - 2.0_f64.powi(-10))
            }
        }
        EasingKind::Spring => spring
            .copied()
            .unwrap_or_else(|| SpringParams::from_overshoot(0.06))
            .eval(t),
    }
}

fn smoothstep(edge0: f64, edge1: f64, value: f64) -> f64 {
    let t = ((value - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn mod10(v: i64) -> i64 {
    ((v % 10) + 10) % 10
}

const COMPACT_UNITS: [(f64, &str); 4] = [
    (1e12, "T"),
    (1e9, "B"),
    (1e6, "M"),
    (1e3, "K"),
];

pub fn decimal_places(num: f64) -> usize {
    let s = format!("{}", num);
    if let Some((_, frac)) = s.split_once('.') {
        if let Ok(parsed) = frac.parse::<u64>() {
            if parsed != 0 {
                return frac.len().min(6);
            }
        }
    }
    0
}

#[derive(Clone, Debug)]
struct ScaleSpec {
    size: f64,
    label: &'static str,
    digits: usize,
}

fn scale_for(value: f64, compact: bool, decimals: Option<usize>, places: usize) -> ScaleSpec {
    if !compact {
        return ScaleSpec {
            size: 1.0,
            label: "",
            digits: places,
        };
    }
    let abs_val = value.abs();
    let (size, label) = COMPACT_UNITS
        .iter()
        .copied()
        .find(|(sz, _)| abs_val >= sz * 0.9995)
        .unwrap_or((1.0, ""));
    let digits = decimals.unwrap_or_else(|| {
        if !label.is_empty() {
            if abs_val / size < 100.0 { 1 } else { 0 }
        } else {
            places
        }
    });
    ScaleSpec { size, label, digits }
}

struct SplitParts {
    negative: bool,
    int_digits: Vec<u8>,
    frac_digits: Vec<u8>,
    int_str: String,
    frac_str: String,
}

fn split_number(value: f64, digits: usize, size: f64) -> SplitParts {
    let scaled = value.abs() / size;
    let fixed = format!("{:.*}", digits, scaled);
    let parsed: f64 = fixed.parse().unwrap_or(0.0);
    let negative = value < 0.0 && parsed != 0.0;
    let (int_part, frac_part) = fixed.split_once('.').unwrap_or((&fixed, ""));
    let int_digits = int_part.bytes().map(|b| b.saturating_sub(b'0')).collect();
    let frac_digits = frac_part.bytes().map(|b| b.saturating_sub(b'0')).collect();
    SplitParts {
        negative,
        int_digits,
        frac_digits,
        int_str: int_part.to_string(),
        frac_str: frac_part.to_string(),
    }
}

fn group_digits(int_str: &str, separator: char) -> String {
    if separator == '\0' {
        return int_str.to_string();
    }
    let bytes = int_str.as_bytes();
    let mut out = String::with_capacity(bytes.len() + bytes.len() / 3);
    for (idx, &b) in bytes.iter().enumerate() {
        if idx > 0 && (bytes.len() - idx) % 3 == 0 {
            out.push(separator);
        }
        out.push(b as char);
    }
    out
}

pub fn format_number_display(
    value: f64,
    compact: bool,
    decimals: Option<usize>,
    places: usize,
    separator: char,
    prefix: &str,
    suffix: &str,
) -> String {
    let spec = scale_for(value, compact, decimals, places);
    let parts = split_number(value, spec.digits, spec.size);
    let grouped = group_digits(&parts.int_str, separator);
    let sign = if parts.negative { "-" } else { "" };
    if parts.frac_str.is_empty() {
        format!("{}{}{}{}{}", prefix, sign, grouped, spec.label, suffix)
    } else {
        format!(
            "{}{}{}.{}{}{}",
            prefix, sign, grouped, parts.frac_str, spec.label, suffix
        )
    }
}

#[derive(Clone, Debug)]
pub struct RollColumn {
    pub place: i32,
    pub from_digit: i64,
    pub to_digit: i64,
    pub delta: i64,
    pub enter: bool,
    pub leave: bool,
    spring: SpringParams,
}

#[derive(Clone, Debug)]
pub struct RollSlot {
    pub is_digit: bool,
    pub ch: char,
    pub col_index: Option<usize>,
    pub enter: bool,
    pub leave: bool,
    pub follow: Option<usize>,
}

#[derive(Clone, Debug)]
pub struct RollModel {
    pub slots: Vec<RollSlot>,
    pub columns: Vec<RollColumn>,
    pub label: &'static str,
}

impl RollModel {
    pub fn build(
        from_val: f64,
        to_val: f64,
        spin: bool,
        compact: bool,
        decimals: Option<usize>,
        places: usize,
        separator: char,
    ) -> Self {
        let spec = scale_for(to_val, compact, decimals, places);
        let pa = split_number(from_val, spec.digits, spec.size);
        let pb = split_number(to_val, spec.digits, spec.size);
        let length = pa.int_digits.len().max(pb.int_digits.len()) as i32;
        let digits_i32 = spec.digits as i32;

        let mut slots = Vec::new();
        let mut columns = Vec::new();

        if pa.negative || pb.negative {
            slots.push(RollSlot {
                is_digit: false,
                ch: '-',
                col_index: None,
                enter: !pa.negative,
                leave: !pb.negative,
                follow: None,
            });
        }

        let digit_at = |parts: &SplitParts, place: i32| -> Option<i64> {
            if place < 0 {
                let idx = (-place - 1) as usize;
                parts.frac_digits.get(idx).map(|&d| d as i64)
            } else {
                let rev = place as usize;
                if rev < parts.int_digits.len() {
                    Some(parts.int_digits[parts.int_digits.len() - 1 - rev] as i64)
                } else {
                    None
                }
            }
        };

        for place in (-digits_i32..length).rev() {
            if place == -1 {
                slots.push(RollSlot {
                    is_digit: false,
                    ch: '.',
                    col_index: None,
                    enter: false,
                    leave: false,
                    follow: None,
                });
            }
            let start = digit_at(&pa, place);
            let end = digit_at(&pb, place);
            let col_idx = columns.len();
            let col = RollColumn {
                place,
                from_digit: start.unwrap_or(0),
                to_digit: end.unwrap_or(0),
                delta: 0,
                enter: start.is_none(),
                leave: end.is_none(),
                spring: SpringParams::from_overshoot(0.06),
            };
            columns.push(col);
            slots.push(RollSlot {
                is_digit: true,
                ch: char::from_digit(start.unwrap_or(0) as u32, 10).unwrap_or('0'),
                col_index: Some(col_idx),
                enter: start.is_none(),
                leave: end.is_none(),
                follow: None,
            });
            if separator != '\0' && place > 0 && place % 3 == 0 {
                slots.push(RollSlot {
                    is_digit: false,
                    ch: separator,
                    col_index: None,
                    enter: false,
                    leave: false,
                    follow: Some(col_idx),
                });
            }
        }

        let up = spin || to_val >= from_val;
        let col_count = columns.len();
        let diff = (to_val - from_val).abs();
        for (idx, col) in columns.iter_mut().enumerate() {
            let rank = (col_count - 1 - idx) as i64;
            let base = if up {
                mod10(col.to_digit - col.from_digit)
            } else {
                -mod10(col.from_digit - col.to_digit)
            };
            let turns = if spin {
                (3 - rank).max(1)
            } else {
                let denom = spec.size * 10.0_f64.powi(col.place + 1);
                let step_turns = if denom > 0.0 {
                    (diff / denom).floor() as i64
                } else {
                    0
                };
                step_turns.min((3 - rank).max(0))
            };
            col.delta = base + if up { 10 } else { -10 } * turns;
            let overshoot = (0.35 / (col.delta.abs().max(1) as f64)).clamp(0.01, 0.12);
            col.spring = SpringParams::from_overshoot(overshoot);
        }

        Self {
            slots,
            columns,
            label: spec.label,
        }
    }
}

pub const CELL_EM: f64 = 1.2;
pub const MAX_STAGGER_S: f64 = 0.07;

pub struct CountUpEngine {
    pub from_cfg: f64,
    pub to_cfg: f64,
    pub direction_down: bool,
    pub delay_s: f64,
    pub duration_s: f64,
    pub separator: char,
    pub prefix: String,
    pub suffix: String,
    pub mode: CountMode,
    pub easing: EasingKind,
    pub compact: bool,
    pub decimals: Option<usize>,
    pub replay_on_hover: bool,

    pub started: bool,
    pub running: bool,
    pub play_id: u64,
    pub anim_from: f64,
    pub anim_to: f64,
    pub current_value: f64,
    pub start_time_ms: f64,
    pub active_delay_s: f64,
    spring: SpringParams,
    pub model: Option<RollModel>,
}

impl CountUpEngine {
    pub fn new() -> Self {
        Self {
            from_cfg: 0.0,
            to_cfg: 0.0,
            direction_down: false,
            delay_s: 0.0,
            duration_s: 1.1,
            separator: ',',
            prefix: String::new(),
            suffix: String::new(),
            mode: CountMode::Roll,
            easing: EasingKind::EaseOut,
            compact: false,
            decimals: Some(0),
            replay_on_hover: true,
            started: false,
            running: false,
            play_id: 0,
            anim_from: 0.0,
            anim_to: 0.0,
            current_value: 0.0,
            start_time_ms: 0.0,
            active_delay_s: 0.0,
            spring: SpringParams::from_overshoot(0.06),
            model: None,
        }
    }

    pub fn places(&self) -> usize {
        self.decimals.unwrap_or_else(|| {
            decimal_places(self.from_cfg).max(decimal_places(self.to_cfg))
        })
    }

    pub fn start_value(&self) -> f64 {
        if self.direction_down { self.to_cfg } else { self.from_cfg }
    }

    pub fn end_value(&self) -> f64 {
        if self.direction_down { self.from_cfg } else { self.to_cfg }
    }

    pub fn format_current(&self) -> String {
        format_number_display(
            self.current_value,
            self.compact,
            self.decimals,
            self.places(),
            self.separator,
            &self.prefix,
            &self.suffix,
        )
    }

    pub fn format_final(&self) -> String {
        let target = if self.started { self.anim_to } else { self.end_value() };
        format_number_display(
            target,
            self.compact,
            self.decimals,
            self.places(),
            self.separator,
            &self.prefix,
            &self.suffix,
        )
    }

    pub fn begin_play(&mut self, from: f64, to: f64, spin: bool, delay_s: f64, now_ms: f64) {
        self.started = true;
        self.running = true;
        self.play_id += 1;
        self.anim_from = from;
        self.anim_to = to;
        self.start_time_ms = now_ms;
        self.active_delay_s = delay_s.max(0.0);
        if self.mode == CountMode::Roll {
            self.model = Some(RollModel::build(
                from,
                to,
                spin,
                self.compact,
                self.decimals,
                self.places(),
                self.separator,
            ));
        } else {
            self.model = None;
        }
    }

    /// Updates target cleanly when real-time download updates arrive.
    pub fn set_target(&mut self, new_to: f64, now_ms: f64) -> bool {
        let changed = (new_to - self.to_cfg).abs() > 1e-6 || !self.started;
        self.to_cfg = new_to;
        if !changed {
            return false;
        }
        let target = self.end_value();
        let start_from = if self.started {
            self.current_value
        } else {
            self.start_value()
        };
        let delay = if self.started { 0.0 } else { self.delay_s };
        self.begin_play(start_from, target, false, delay, now_ms);
        true
    }

    pub fn trigger_replay(&mut self, now_ms: f64) -> bool {
        if !self.replay_on_hover || self.running || !self.started {
            return false;
        }
        if self.mode == CountMode::Roll {
            let cur = self.current_value;
            self.begin_play(cur, cur, true, 0.0, now_ms);
        } else {
            self.begin_play(self.start_value(), self.end_value(), false, 0.0, now_ms);
        }
        true
    }

    /// Advances animation state and populates `out` buffer for zero-allocation WASM rendering:
    /// Layout per frame:
    ///   out[0] = running (1.0 or 0.0)
    ///   out[1] = settled_just_now (1.0 or 0.0)
    ///   out[2] = numeric current_value (f32)
    ///   out[3] = slot count (for roll mode)
    /// Then for each slot i in 0..slot_count (6 floats per slot):
    ///   base + 0 = is_digit (1.0 or 0.0)
    ///   base + 1 = width_ratio (0..1; negative -> 1.0 settled)
    ///   base + 2 = opacity (0..1; negative -> 1.0 settled)
    ///   base + 3 = translate_em (strip translateY in em)
    ///   base + 4 = blur_sigma (px)
    ///   base + 5 = window_base_digit_0_to_9 (integer 0..9 wrapping mod 10)
    pub fn step(&mut self, now_ms: f64, font_size_px: f64, out: &mut Vec<f32>) {
        out.clear();
        if !self.started {
            out.extend_from_slice(&[0.0, 0.0, self.current_value as f32, 0.0]);
            return;
        }

        let elapsed_s = ((now_ms - self.start_time_ms) / 1000.0) - self.active_delay_s;
        if elapsed_s < 0.0 {
            let slot_count = self.model.as_ref().map(|m| m.slots.len()).unwrap_or(0);
            out.extend_from_slice(&[1.0, 0.0, self.current_value as f32, slot_count as f32]);
            if let Some(model) = &self.model {
                for slot in &model.slots {
                    if let Some(col_idx) = slot.col_index {
                        let col = &model.columns[col_idx];
                        let w = if col.enter { 0.0 } else { 1.0 };
                        let op = if col.enter { 0.0 } else { 1.0 };
                        out.extend_from_slice(&[
                            1.0,
                            w,
                            op,
                            -(1.0 * CELL_EM) as f32,
                            0.0,
                            mod10(col.from_digit - 1) as f32,
                        ]);
                    } else {
                        let hidden = slot.enter
                            || slot
                                .follow
                                .and_then(|ci| model.columns.get(ci))
                                .map(|c| c.enter)
                                .unwrap_or(false);
                        let w = if hidden { 0.0 } else { 1.0 };
                        let op = if hidden { 0.0 } else { 1.0 };
                        out.extend_from_slice(&[0.0, w, op, 0.0, 0.0, 0.0]);
                    }
                }
            }
            return;
        }

        let total = self.duration_s.max(0.0);
        let overall = if total > 0.0 {
            (elapsed_s / total).clamp(0.0, 1.0)
        } else {
            1.0
        };
        let t = if total > 0.0 { elapsed_s.min(total) } else { 1.0 };
        let overall_eased = eval_easing(self.easing, Some(&self.spring), overall);

        let mut settled_just_now = 0.0_f32;
        if self.running && overall >= 1.0 {
            self.running = false;
            self.current_value = self.anim_to;
            settled_just_now = 1.0;
        } else {
            self.current_value = self.anim_from + (self.anim_to - self.anim_from) * overall_eased;
        }

        let slot_count = self.model.as_ref().map(|m| m.slots.len()).unwrap_or(0);
        out.extend_from_slice(&[
            if self.running { 1.0 } else { 0.0 },
            settled_just_now,
            self.current_value as f32,
            slot_count as f32,
        ]);

        if let Some(model) = &self.model {
            let col_count = model.columns.len();
            let stagger = if col_count > 1 {
                MAX_STAGGER_S.min((total * 0.4) / ((col_count - 1) as f64))
            } else {
                0.0
            };
            let span = (total - stagger * (col_count.saturating_sub(1) as f64)).max(0.001);
            let cell = CELL_EM * font_size_px.max(12.0);

            let mut col_presences = vec![1.0_f64; col_count];
            let mut col_settled_enter = vec![false; col_count];
            let mut col_results = vec![(0.0_f32, 0.0_f32, 1.0_f32, 1.0_f32, 0.0_f32); col_count];

            for (idx, col) in model.columns.iter().enumerate() {
                let u = if !self.running {
                    1.0
                } else {
                    ((t - (idx as f64) * stagger) / span).clamp(0.0, 1.0)
                };
                let eased = if self.easing == EasingKind::Spring {
                    col.spring.eval(u)
                } else {
                    eval_easing(self.easing, Some(&self.spring), u)
                };
                let pos = (col.from_digit as f64) + (col.delta as f64) * eased;
                let base = pos.floor() as i64;
                let frac = pos - (base as f64);
                let translate_em = (-(1.0 + frac) * CELL_EM) as f32;

                let u0 = (u - 0.004).max(0.0);
                let u1 = (u + 0.004).min(1.0);
                let speed = if u1 > u0 && u > 0.0 && u < 1.0 {
                    let e0 = if self.easing == EasingKind::Spring {
                        col.spring.eval(u0)
                    } else {
                        eval_easing(self.easing, Some(&self.spring), u0)
                    };
                    let e1 = if self.easing == EasingKind::Spring {
                        col.spring.eval(u1)
                    } else {
                        eval_easing(self.easing, Some(&self.spring), u1)
                    };
                    ((col.delta.abs() as f64) * (e1 - e0).abs()) / (u1 - u0) / span
                } else {
                    0.0
                };
                let sigma = if u > 0.0 && u < 1.0 {
                    ((speed * cell) / 600.0).min(cell * 0.05)
                } else {
                    0.0
                };

                let mut width_ratio = -1.0_f32;
                let mut opacity = -1.0_f32;
                if col.enter || col.leave {
                    let pres = if col.enter {
                        smoothstep(0.0, 0.45, u)
                    } else {
                        1.0 - smoothstep(0.55, 1.0, u)
                    };
                    col_presences[idx] = pres;
                    let settled = col.enter && u >= 1.0;
                    col_settled_enter[idx] = settled;
                    if !settled {
                        width_ratio = pres as f32;
                        opacity = pres as f32;
                    }
                }

                col_results[idx] = (
                    translate_em,
                    if sigma > 0.2 { sigma as f32 } else { 0.0 },
                    width_ratio,
                    opacity,
                    mod10(base - 1) as f32,
                );
            }

            for slot in &model.slots {
                if let Some(ci) = slot.col_index {
                    let (tr, sig, w, op, d0) = col_results[ci];
                    out.extend_from_slice(&[1.0, w, op, tr, sig, d0]);
                } else {
                    let mut width_ratio = -1.0_f32;
                    let mut opacity = -1.0_f32;
                    if let Some(follow_ci) = slot.follow {
                        if let Some(fcol) = model.columns.get(follow_ci) {
                            if fcol.enter || fcol.leave {
                                let p = col_presences[follow_ci];
                                let settled = fcol.enter && p >= 1.0;
                                if !settled {
                                    width_ratio = p as f32;
                                    opacity = p as f32;
                                }
                            }
                        }
                    } else if slot.enter || slot.leave {
                        let pres = if slot.enter {
                            smoothstep(0.0, 0.3, overall)
                        } else {
                            1.0 - smoothstep(0.7, 1.0, overall)
                        };
                        let settled = slot.enter && overall >= 1.0;
                        if !settled {
                            width_ratio = pres as f32;
                            opacity = pres as f32;
                        }
                    }
                    out.extend_from_slice(&[0.0, width_ratio, opacity, 0.0, 0.0, 0.0]);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_standard_and_compact() {
        assert_eq!(
            format_number_display(12450.0, false, Some(0), 0, ',', "", ""),
            "12,450"
        );
        assert_eq!(
            format_number_display(12460.0, true, None, 0, ',', "", "+"),
            "12.5K+"
        );
    }

    #[test]
    fn roll_model_adds_entering_column_and_separator() {
        let model = RollModel::build(998.0, 1002.0, false, false, Some(0), 0, ',');
        assert_eq!(model.columns.len(), 4);
        assert!(model.columns[0].enter);
        assert!(model.slots.iter().any(|s| s.ch == ',' && s.follow == Some(0)));
        assert_eq!(model.columns[3].to_digit, 2);
    }

    #[test]
    fn realtime_target_update_rolls_smoothly_to_new_total() {
        let mut engine = CountUpEngine::new();
        engine.duration_s = 1.0;
        engine.set_target(100.0, 0.0);
        let mut buf = Vec::new();
        engine.step(500.0, 20.0, &mut buf);
        assert!(engine.current_value > 10.0 && engine.current_value < 100.0);

        // Live increment arrives mid-animation!
        assert!(engine.set_target(105.0, 500.0));
        assert!((engine.anim_from - engine.current_value).abs() < 1e-6);
        engine.step(2000.0, 20.0, &mut buf);
        assert_eq!(engine.running, false);
        assert!((engine.current_value - 105.0).abs() < 1e-6);
    }
}
