// Yapıştırılan kodun türü (docs/UYELIK.md §4.1): her yapıştırma kutusu öneki tanır ve yanlış yere
// yapıştırılan kod için doğru yeri söyler. Yalnızca önek bakılır; kodun geçerliliğini ilgili
// çözücü (oda kodu: invite/codec.ts, diğerleri: Rust) denetler.

import { cleanPastedCode } from './invite/codec'

export type CodeKind = 'room' | 'membership' | 'friend' | 'recovery'

const PREFIXES: readonly [RegExp, CodeKind][] = [
  [/^ALPV\d*(\.|$)/i, 'room'],
  [/^ALPU\d*(\.|$)/i, 'membership'],
  [/^ALPA\d*(\.|$)/i, 'friend'],
  [/^ALPK\d*(\.|$)/i, 'recovery'],
]

/** Önekten tür; tanınmıyorsa `null`. */
export function codeKind(text: string): CodeKind | null {
  const code = cleanPastedCode(text.slice(0, 64))
  for (const [re, kind] of PREFIXES) if (re.test(code)) return kind
  return null
}

/**
 * Kod yanlış kutuya yapıştırıldığında gösterilecek yön metni. `member`: bu klasörde hesap var
 * (doğru yer hesap durumuna göre değişir).
 */
export function wrongBoxText(kind: CodeKind, member: boolean): string {
  switch (kind) {
    case 'room':
      return 'Bu bir oda kodu. Ana sayfadaki "Koda katıl" kutusuna yapıştır.'
    case 'membership':
      return member
        ? 'Bu bir üyelik daveti; sen zaten üyesin. Arkadaş olmak için ondan arkadaş kodu iste.'
        : 'Bu bir üyelik daveti. Kenar çubuğundaki "Üye ol" ile kullanılır.'
    case 'friend':
      return member
        ? 'Bu bir arkadaş kodu. Kenar çubuğundaki "Arkadaş ekle" ekranına yapıştır.'
        : 'Bu bir arkadaş kodu; yalnızca üyeler kullanabilir. Önce üyelik davetiyle üye olmalısın.'
    case 'recovery':
      return member
        ? 'Bu bir kurtarma kodu. Kimseyle paylaşma; Ayarlar → Hesap bölümünde kullanılır.'
        : 'Bu bir kurtarma kodu. Kimseyle paylaşma; "Üye ol" ekranında "Kurtarma kodum var" ile kullanılır.'
  }
}
