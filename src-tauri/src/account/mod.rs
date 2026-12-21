//! İsteğe bağlı üyelik: hesap dosyası, anahtarlar ve buluşma sunucusu bağlantısı
//! (docs/UYELIK.md). Bu modül Tauri tiplerinden bağımsızdır; Tauri katmanı yalnızca komutları
//! ve olayları çevirir. Özel anahtarlar ve sırlar arayüze geçmez; istisna yalnızca
//! kullanıcıya gösterilen ya da kullanıcının yapıştırdığı kurtarma ve davet KODLARIDIR.

pub mod client;
pub mod machine;
pub mod store;
