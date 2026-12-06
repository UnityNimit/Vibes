mod countup;
mod svg_sdf;

use countup::{CountMode, CountUpEngine, EasingKind};
use std::cell::RefCell;
use svg_sdf::SvgShapeSdf;

struct WebState {
    countup: CountUpEngine,
    frame_buf: Vec<f32>,
    text_buf: Vec<u8>,
    svg_sdf: Option<SvgShapeSdf>,
    svg_out: [f32; 3],
}

thread_local! {
    static STATE: RefCell<WebState> = RefCell::new(WebState {
        countup: CountUpEngine::new(),
        frame_buf: Vec::with_capacity(128),
        text_buf: Vec::with_capacity(64),
        svg_sdf: None,
        svg_out: [0.0; 3],
    });
}

#[no_mangle]
pub extern "C" fn countup_configure(
    from: f64,
    duration_s: f64,
    delay_s: f64,
    mode: u8,
    easing: u8,
    compact: u8,
    decimals: i32,
    separator_code: u32,
    replay_on_hover: u8,
) {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        st.countup.from_cfg = from;
        st.countup.duration_s = duration_s.max(0.0);
        st.countup.delay_s = delay_s.max(0.0);
        st.countup.mode = CountMode::from_u8(mode);
        st.countup.easing = EasingKind::from_u8(easing);
        st.countup.compact = compact != 0;
        st.countup.decimals = if decimals >= 0 {
            Some(decimals as usize)
        } else {
            None
        };
        st.countup.separator = char::from_u32(separator_code).unwrap_or(',');
        st.countup.replay_on_hover = replay_on_hover != 0;
    });
}

/// Updates target total in real time. Returns 1 if a new roll/count animation started.
#[no_mangle]
pub extern "C" fn countup_set_target(new_to: f64, now_ms: f64) -> u32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        if st.countup.set_target(new_to, now_ms) { 1 } else { 0 }
    })
}

#[no_mangle]
pub extern "C" fn countup_replay(now_ms: f64) -> u32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        if st.countup.trigger_replay(now_ms) { 1 } else { 0 }
    })
}

/// Returns a metadata descriptor as JSON in the shared `text_buf` for constructing DOM roll slots.
#[no_mangle]
pub extern "C" fn countup_get_layout_json() -> u32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let mut json = String::from("{");
        let label = st.countup.model.as_ref().map(|m| m.label).unwrap_or("");
        let play_id = st.countup.play_id;
        let final_text = st.countup.format_final();
        json.push_str(&format!(
            "\"playId\":{},\"label\":\"{}\",\"finalText\":\"{}\",\"slots\":[",
            play_id, label, final_text
        ));
        if let Some(model) = &st.countup.model {
            for (i, slot) in model.slots.iter().enumerate() {
                if i > 0 {
                    json.push(',');
                }
                let hidden = if let Some(ci) = slot.col_index {
                    model.columns[ci].enter
                } else {
                    slot.enter
                        || slot
                            .follow
                            .and_then(|ci| model.columns.get(ci))
                            .map(|c| c.enter)
                            .unwrap_or(false)
                };
                let from_d = slot
                    .col_index
                    .and_then(|ci| model.columns.get(ci))
                    .map(|c| c.from_digit)
                    .unwrap_or(0);
                json.push_str(&format!(
                    "{{\"isDigit\":{},\"ch\":\"{}\",\"hidden\":{},\"from\":{}}}",
                    slot.is_digit, slot.ch, hidden, from_d
                ));
            }
        }
        json.push_str("]}");
        st.text_buf.clear();
        st.text_buf.extend_from_slice(json.as_bytes());
        st.text_buf.len() as u32
    })
}

#[no_mangle]
pub extern "C" fn countup_format_current() -> u32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let s = st.countup.format_current();
        st.text_buf.clear();
        st.text_buf.extend_from_slice(s.as_bytes());
        st.text_buf.len() as u32
    })
}

#[no_mangle]
pub extern "C" fn text_buf_ptr() -> *const u8 {
    STATE.with(|cell| cell.borrow().text_buf.as_ptr())
}

#[no_mangle]
pub extern "C" fn countup_step(now_ms: f64, font_size_px: f32) -> *const f32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let mut tmp = std::mem::take(&mut st.frame_buf);
        st.countup.step(now_ms, font_size_px as f64, &mut tmp);
        st.frame_buf = tmp;
        st.frame_buf.as_ptr()
    })
}

#[no_mangle]
pub extern "C" fn svg_init_logo() {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        if st.svg_sdf.is_none() {
            st.svg_sdf = Some(SvgShapeSdf::build_logo());
        }
    });
}

#[no_mangle]
pub extern "C" fn svg_sample_logo(
    x: f32,
    y: f32,
    left: f32,
    top: f32,
    size_px: f32,
) -> *const f32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        if st.svg_sdf.is_none() {
            st.svg_sdf = Some(SvgShapeSdf::build_logo());
        }
        let res = st
            .svg_sdf
            .as_ref()
            .unwrap()
            .sample_px(x, y, left, top, size_px);
        st.svg_out = [res.0, res.1, res.2];
        st.svg_out.as_ptr()
    })
}
