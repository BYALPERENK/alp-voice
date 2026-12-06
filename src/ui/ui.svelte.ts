// Arayüz gezinme durumu. Her şey tek pencerede: ana alanda görünüm değişir.

export type View = 'main' | 'settings'
export type SettingsTab = 'audio' | 'talk' | 'profile' | 'diagnostics' | 'about'

export const ui = $state({
  view: 'main' as View,
  settingsTab: 'audio' as SettingsTab,
})

export function openSettings(tab: SettingsTab = 'audio'): void {
  ui.settingsTab = tab
  ui.view = 'settings'
}
