//! Ayar dosyası (`settings.json`) ve pencere boyutu (`window.json`), veri klasöründe.
//!
//! - İçerik arayüz tarafından şema doğrulamasından geçirilir; Rust yalnızca boyut ve
//!   "nesne mi" kontrolü yapar.
//! - Yazma atomiktir: önce `.tmp` dosyasına yazılır, sonra yerine taşınır (yarıda kalan
//!   yazma ayar dosyasını bozmaz).
//! - Veri klasörü geçiciyse (exe klasörü yazılamıyor) hiçbir şey kaydedilmez.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

const SETTINGS_FILE: &str = "settings.json";
const WINDOW_FILE: &str = "window.json";
const MAX_BYTES: u64 = 64 * 1024;

fn read_limited(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

/// Ayarları okur. Dosya yoksa ya da bozuksa `None` (bozuk dosya `.bad` olarak saklanır).
pub fn load(dir: &Path) -> Option<Value> {
    let path = dir.join(SETTINGS_FILE);
    let text = read_limited(&path)?;
    match serde_json::from_str::<Value>(&text) {
        Ok(v) if v.is_object() => Some(v),
        _ => {
            let _ = fs::rename(&path, dir.join("settings.json.bad"));
            None
        }
    }
}

pub fn save(dir: &Path, value: &Value) -> Result<(), String> {
    if !value.is_object() {
        return Err("ayarlar bir nesne olmalı".into());
    }
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    if text.len() as u64 > MAX_BYTES {
        return Err("ayarlar çok büyük".into());
    }
    write_atomic(&dir.join(SETTINGS_FILE), &text)
}

#[derive(Serialize, Deserialize, Clone, Copy)]
pub struct WindowState {
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
}

pub const MIN_W: f64 = 760.0;
pub const MIN_H: f64 = 520.0;

impl Default for WindowState {
    fn default() -> Self {
        WindowState { width: 1000.0, height: 660.0, maximized: false }
    }
}

impl WindowState {
    fn sane(self) -> Self {
        let ok = |v: f64, lo: f64, hi: f64| if v.is_finite() { v.clamp(lo, hi) } else { lo };
        WindowState {
            width: ok(self.width, MIN_W, 5000.0),
            height: ok(self.height, MIN_H, 3000.0),
            maximized: self.maximized,
        }
    }
}

pub fn load_window(dir: &Path) -> WindowState {
    read_limited(&dir.join(WINDOW_FILE))
        .and_then(|t| serde_json::from_str::<WindowState>(&t).ok())
        .map(WindowState::sane)
        .unwrap_or_default()
}

pub fn save_window(dir: &Path, state: WindowState) {
    if let Ok(text) = serde_json::to_string(&state.sane()) {
        let _ = write_atomic(&dir.join(WINDOW_FILE), &text);
    }
}

/// Kaydetmeye izin var mı (geçici klasörde kaydedilmez) ve nereye.
pub fn target(root: &Path, temporary: bool) -> Option<PathBuf> {
    (!temporary).then(|| root.to_path_buf())
}
