//! İsteğe bağlı üyelik (docs/UYELIK.md): hesap dosyası, anahtarlar, buluşma sunucusu bağlantısı.
//!
//! Tauri türleri yalnızca `ipc` köprüsündedir; diğer katmanlar Tauri'siz test edilir. Gizli
//! anahtarlar arayüze hiçbir zaman geçmez (yalnızca gösterilecek kurtarma/davet KODLARI).

pub mod client;
pub mod flows;
pub mod friends;
pub mod ipc;
pub mod join;
pub mod machine;
pub mod store;
#[cfg(test)]
pub(crate) mod testutil;
