//! Veri klasörü: exe'nin yanındaki `alp-voice-data\` (bkz. docs/MIMARI.md §12.1).
//!
//! - Yer, çalışma dizininden değil exe'nin gerçek konumundan bulunur.
//! - Geliştirici parametresi `--data-dir <mutlak yol>` ile değiştirilebilir (tek makinede çok örnek testi).
//! - Klasördeki `.lock` dosyası paylaşımsız açık tutulur: aynı veri klasörüyle ikinci örnek açılamaz.
//!   Kilit dosyasının oluşturulabilmesi aynı zamanda klasörün yazılabilir olduğunu gösterir.
//! - Klasör yazılabilir değilse `%TEMP%\alp-voice\<rastgele>` altında geçici klasör kullanılır;
//!   yalnızca bu uygulamaya ait kökteki, kilidi alınabilen (kullanılmayan) klasörler temizlenir.

use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

const DATA_DIR_NAME: &str = "alp-voice-data";
const TEMP_ROOT_NAME: &str = "alp-voice";
const LOCK_FILE: &str = ".lock";

pub struct DataDir {
    pub root: PathBuf,
    pub temporary: bool,
    /// Süreç boyunca açık kalır; kapanınca kilit kalkar.
    lock: File,
}

pub enum DataDirError {
    AlreadyRunning(PathBuf),
    Io(String),
}

impl DataDir {
    pub fn webview_dir(&self) -> PathBuf {
        self.root.join("webview")
    }

    /// Kilidi bırakır. Geçici klasör burada silinmez: WebView2 alt süreçleri dosyaları
    /// hâlâ tutuyor olabilir. Bir sonraki açılışta `cleanup_stale_temp_dirs` temizler.
    pub fn release(self) {
        drop(self.lock);
    }
}

/// Komut satırından `--data-dir <yol>` ya da `--data-dir=<yol>` okur. Yol mutlak olmalı.
fn data_dir_arg() -> Result<Option<PathBuf>, DataDirError> {
    let mut args = std::env::args_os().skip(1);
    while let Some(a) = args.next() {
        let s = a.to_string_lossy().into_owned();
        let value = if s == "--data-dir" {
            args.next()
        } else if let Some(v) = s.strip_prefix("--data-dir=") {
            Some(v.into())
        } else {
            continue;
        };
        let p = value.map(PathBuf::from).filter(|p| !p.as_os_str().is_empty());
        return match p {
            Some(p) if p.is_absolute() => Ok(Some(p)),
            _ => Err(DataDirError::Io("--data-dir için mutlak bir klasör yolu gerekli".into())),
        };
    }
    Ok(None)
}

pub fn resolve() -> Result<DataDir, DataDirError> {
    let preferred = match data_dir_arg()? {
        Some(p) => p,
        None => {
            let exe = std::env::current_exe().map_err(|e| DataDirError::Io(e.to_string()))?;
            let dir = exe
                .parent()
                .ok_or_else(|| DataDirError::Io("exe klasörü bulunamadı".into()))?;
            dir.join(DATA_DIR_NAME)
        }
    };

    cleanup_stale_temp_dirs();

    match try_lock_dir(&preferred) {
        Ok(lock) => return Ok(DataDir { root: preferred, temporary: false, lock }),
        Err(e @ DataDirError::AlreadyRunning(_)) => return Err(e),
        Err(DataDirError::Io(_)) => {} // yazılamıyor: geçici klasöre düş
    }

    let tmp = temp_root().join(random_name());
    fs::create_dir_all(temp_root()).map_err(|e| DataDirError::Io(e.to_string()))?;
    fs::create_dir(&tmp).map_err(|e| DataDirError::Io(e.to_string()))?;
    let lock = try_lock_dir(&tmp)?;
    Ok(DataDir { root: tmp, temporary: true, lock })
}

fn temp_root() -> PathBuf {
    std::env::temp_dir().join(TEMP_ROOT_NAME)
}

fn random_name() -> String {
    // Kriptografik olması gerekmez; yalnızca PID yeniden kullanımında çakışmasın.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{:x}-{:x}", std::process::id(), nanos)
}

/// Klasörü oluşturur ve kilit dosyasını paylaşımsız açar.
fn try_lock_dir(dir: &Path) -> Result<File, DataDirError> {
    fs::create_dir_all(dir).map_err(|e| DataDirError::Io(format!("{}: {e}", dir.display())))?;
    let path = dir.join(LOCK_FILE);
    match open_exclusive(&path) {
        Ok(f) => Ok(f),
        Err(e) if is_sharing_violation(&e) => Err(DataDirError::AlreadyRunning(dir.to_path_buf())),
        Err(e) => Err(DataDirError::Io(format!("{}: {e}", path.display()))),
    }
}

#[cfg(windows)]
fn open_exclusive(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    OpenOptions::new().read(true).write(true).create(true).truncate(false).share_mode(0).open(path)
}

#[cfg(not(windows))]
fn open_exclusive(path: &Path) -> io::Result<File> {
    OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path)
}

fn is_sharing_violation(e: &io::Error) -> bool {
    e.raw_os_error() == Some(32) // ERROR_SHARING_VIOLATION
}

/// Zorla kapatılmış önceki örneklerden kalan geçici klasörleri temizler.
/// Yalnızca `%TEMP%\alp-voice\` altına bakar; kilidi ALINABİLEN klasörleri siler,
/// kilit herhangi bir nedenle alınamazsa dokunmaz.
fn cleanup_stale_temp_dirs() {
    let Ok(entries) = fs::read_dir(temp_root()) else { return };
    for entry in entries.flatten() {
        let dir = entry.path();
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let Ok(lock) = open_exclusive(&dir.join(LOCK_FILE)) else { continue };
        // Kilit elimizdeyken içeriği sil, sonra kilidi bırakıp kalanı kaldır.
        if let Ok(children) = fs::read_dir(&dir) {
            for child in children.flatten() {
                if child.file_name() == LOCK_FILE {
                    continue;
                }
                let p = child.path();
                let _ = if p.is_dir() { fs::remove_dir_all(&p) } else { fs::remove_file(&p) };
            }
        }
        drop(lock);
        let _ = fs::remove_dir_all(&dir);
    }
}
