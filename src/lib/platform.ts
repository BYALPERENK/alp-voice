// Tauri'ye erişim noktası. Tarayıcıda (ör. Vite önizlemesi) çalışırken komutlar
// sessizce başarısız olur; arayüz yine açılır.

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWindow, type Window } from '@tauri-apps/api/window'

export const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

export async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!inTauri) throw new Error(`Tauri dışında: ${cmd}`)
  return invoke<T>(cmd, args)
}

export async function on<T>(event: string, fn: (payload: T) => void): Promise<UnlistenFn> {
  if (!inTauri) return () => undefined
  return listen<T>(event, (e) => fn(e.payload))
}

export function appWindow(): Window | null {
  return inTauri ? getCurrentWindow() : null
}

export interface AppInfo {
  version: string
  dataDir: string
  webviewDir: string
  temporary: boolean
  debugBuild: boolean
  webviewVersion: string
}
