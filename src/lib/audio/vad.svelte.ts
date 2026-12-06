// Ses algılama göstergesi: çalışan mikrofon zincirinin (görüşme ya da ayarlardaki önizleme)
// gürültü bastırma sonrası seviyesi ve kapı durumu. Arayüzdeki seviye çubuğu bunu çizer.

import { SILENCE_DB } from './worklet/gate'

export const vadMeter = $state({ db: SILENCE_DB, open: false })

export function setVadLevel(db: number, open: boolean): void {
  vadMeter.db = db
  vadMeter.open = open
}

export function resetVadLevel(): void {
  vadMeter.db = SILENCE_DB
  vadMeter.open = false
}
