//! İsteğe bağlı üyelik (docs/UYELIK.md): hesap dosyası, anahtarlar, buluşma sunucusu bağlantısı.
//!
//! Bu modül Tauri türü içermez; komutlar ayrı bir katmanda bağlanır. Gizli anahtarlar arayüze
//! hiçbir zaman geçmez (yalnızca gösterilecek kurtarma/davet KODLARI).

pub mod client;
pub mod flows;
pub mod friends;
pub mod machine;
pub mod store;
#[cfg(test)]
pub(crate) mod testutil;
