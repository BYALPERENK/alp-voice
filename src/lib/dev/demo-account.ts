// YALNIZCA GELİŞTİRME: tarayıcı önizlemesinde hesap ekranlarını görmek için sahte görünüm
// (`?demo=account`, `account-none`, `account-machine`, `account-busy`, `account-restore`).
// App.svelte bunu yalnızca `import.meta.env.DEV` iken yükler; sürüm derlemesine girmez.
// Komutlar Tauri dışında çalışmaz; ekranlar yalnızca görünüm içindir.

import { account, toast } from '../account/account.svelte'
import type { AccountView, Friend } from '../account/types'

const id = (c: string) => c.repeat(43).slice(0, 43)

function friend(nick: string, c: string, extra: Partial<Friend> = {}): Friend {
  return { account: id(c), nick, verified: true, confirmed: true, generation: 1, mutual: true, online: false, room: null, gone: false, conflict: false, ...extra }
}

export function install(search: string): void {
  const kind = /demo=(account[\w-]*)/.exec(search)?.[1] ?? 'account'
  const base: AccountView = {
    seq: 1,
    state: { kind: 'ready' },
    status: { kind: 'online' },
    server: 'ses.ornek.com',
    account: id('Q'),
    nick: 'Alp',
    generation: 1,
    registered: true,
    admin: false,
    rights: 2,
    connect: true,
    restorePending: false,
    backup: null,
    redeemPending: null,
    friends: [
      friend('Mert', 'M', { online: true, room: { count: 3, mode: 'open' } }),
      friend('Ece', 'E', { online: true }),
      friend('Can', 'C', { mutual: false, verified: false }),
      friend('Deniz', 'D'),
      friend('Zeynep', 'Z', { confirmed: false }),
    ],
    invites: [{ id: id('I'), kind: 'friend', expires: Math.floor(Date.now() / 1000) + 5 * 86400 }],
  }
  const view: AccountView =
    kind === 'account-none'
      ? { ...base, state: { kind: 'none' }, status: { kind: 'stopped', stop: { kind: 'no-account' } }, friends: [], invites: [], server: null, account: null, nick: null, rights: null }
      : kind === 'account-machine'
        ? { ...base, state: { kind: 'machine-question' }, status: { kind: 'off' } }
        : kind === 'account-busy'
          ? { ...base, status: { kind: 'stopped', stop: { kind: 'busy' } } }
          : kind === 'account-restore'
            ? { ...base, friends: [], invites: [], restorePending: true, backup: { kind: 'found', id: '1', updated: Math.floor(Date.now() / 1000) - 3 * 86400, friends: 7 } }
            : base
  account.available = true
  account.view = view
  if (kind === 'account') toast('Ece davetini kullandı ve arkadaş listene eklendi.', 'ok')
}
