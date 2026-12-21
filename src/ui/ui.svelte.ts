// Arayüz gezinme durumu. Her şey tek pencerede: ana alanda görünüm değişir.

/**
 * - `main`: ana sayfa / oda
 * - `friends`: arkadaş ekleme ve davetler
 * - `friend`: seçili arkadaşın ayrıntısı (`ui.friend`)
 * - `join`: isteğe bağlı üyelik (üyelik daveti ya da kurtarma koduyla)
 */
export type View = 'main' | 'settings' | 'friends' | 'friend' | 'join'
export type SettingsTab = 'audio' | 'talk' | 'profile' | 'account' | 'diagnostics' | 'about'

export const ui = $state({
  view: 'main' as View,
  settingsTab: 'audio' as SettingsTab,
  /** `friend` görünümünde gösterilen arkadaşın hesap kimliği */
  friend: null as string | null,
})

export function openSettings(tab: SettingsTab = 'audio'): void {
  ui.settingsTab = tab
  ui.view = 'settings'
}

export function openFriend(account: string): void {
  ui.friend = account
  ui.view = 'friend'
}
