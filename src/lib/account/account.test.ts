import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountView, Notice } from './types'

// Tauri köprüsü sahte: her çağrı kaydedilir, cevabı test belirler.
const bridge = vi.hoisted(() => ({
  calls: [] as { cmd: string; args?: Record<string, unknown> }[],
  order: [] as string[],
  handler: (cmd: string, _args?: Record<string, unknown>): Promise<unknown> => Promise.reject(new Error(`unexpected ${cmd}`)),
  listener: null as ((n: unknown) => void) | null,
}))

vi.mock('../platform', () => ({
  inTauri: true,
  call: (cmd: string, args?: Record<string, unknown>) => {
    bridge.calls.push({ cmd, args })
    bridge.order.push(`call:${cmd}`)
    return bridge.handler(cmd, args)
  },
  on: async (event: string, fn: (p: unknown) => void) => {
    bridge.order.push(`listen:${event}`)
    bridge.listener = fn
    return () => (bridge.listener = null)
  },
}))

const {
  account,
  accountKnown,
  finishRestore,
  handleNotice,
  initAccount,
  markAvailableForTest,
  redact,
  redeemFriendCode,
  refresh,
  resetAccountForTest,
  saveNick,
  setConnect,
} = await import('./account.svelte')
const { logs } = await import('../log.svelte')
const { settings } = await import('../settings.svelte')

function view(seq: number, extra: Partial<AccountView> = {}): AccountView {
  return {
    seq,
    state: { kind: 'ready' },
    status: { kind: 'online' },
    server: 'ses.ornek.com',
    account: 'Q'.repeat(43),
    nick: 'Alp',
    generation: 1,
    registered: true,
    admin: false,
    rights: 0,
    connect: true,
    restorePending: false,
    backup: null,
    redeemPending: null,
    friends: [],
    invites: [],
    ...extra,
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  resetAccountForTest()
  bridge.calls.length = 0
  bridge.order.length = 0
  bridge.listener = null
  logs.length = 0
  settings.nick = 'Alp'
  settings.account.connect = true
})

describe('hesap durumu', () => {
  it('önce dinler, sonra okur, sonra kayıtlı bağlantı ayarını uygular', async () => {
    settings.account.connect = false
    bridge.handler = async (cmd) => (cmd === 'account_view' ? view(1) : undefined)
    await initAccount()
    await flush()
    expect(bridge.order.slice(0, 3)).toEqual(['listen:account', 'call:account_view', 'call:account_connect'])
    expect(bridge.calls.find((c) => c.cmd === 'account_connect')?.args).toEqual({ on: false })
    expect(account.view?.seq).toBe(1)
  })

  it('okuma sürerken gelen istekler tek ek okumada birleşir; eski cevap yenisini ezmez', async () => {
    markAvailableForTest()
    const first = deferred<AccountView>()
    let n = 0
    bridge.handler = (cmd) => {
      if (cmd !== 'account_view') return Promise.resolve()
      n++
      return n === 1 ? first.promise : Promise.resolve(view(5))
    }
    const p = refresh()
    void refresh()
    void refresh()
    first.resolve(view(4))
    await p
    expect(n).toBe(2)
    expect(account.view?.seq).toBe(5)

    // Daha küçük numaralı (eski) cevap uygulanmaz.
    bridge.handler = async () => view(3, { nick: 'Eski' })
    await refresh()
    expect(account.view?.seq).toBe(5)
  })

  it('bağlantı ayarı sırayla gönderilir', async () => {
    markAvailableForTest()
    const gate = deferred<void>()
    const seen: unknown[] = []
    bridge.handler = (cmd, args) => {
      if (cmd === 'account_view') return Promise.resolve(view(1))
      seen.push(args?.on)
      return seen.length === 1 ? gate.promise : Promise.resolve()
    }
    setConnect(false)
    setConnect(true)
    await flush()
    expect(seen).toEqual([false])
    gate.resolve()
    await flush()
    await flush()
    expect(seen).toEqual([false, true])
    expect(settings.account.connect).toBe(true)
  })

  it("hesabın imzalı adı yerel ada yazılır", async () => {
    markAvailableForTest()
    bridge.handler = async () => view(1, { nick: 'Alp Can' })
    await refresh()
    expect(settings.nick).toBe('Alp Can')
  })

  it('bildirimler: sonuçlar kullanıcıya söylenir ve görünüm yenilenir', async () => {
    markAvailableForTest()
    bridge.handler = async () => view(1)
    const notices: Notice[] = [
      { kind: 'redeem-failed', inviter: 'B'.repeat(43), error: 'invite-used' },
      { kind: 'friend-added', account: 'C'.repeat(43), nick: 'Ece' },
    ]
    for (const n of notices) handleNotice(n)
    await flush()
    expect(account.toasts.map((t) => t.tone)).toEqual(['error', 'ok'])
    expect(account.toasts[0].text).toContain('daha önce kullanılmış')
    expect(account.toasts[1].text).toContain('Ece')
    expect(bridge.calls.some((c) => c.cmd === 'account_view')).toBe(true)
  })

  it('komut hatası: metin koddan seçilir; yapıştırılan kod günlüğe yazılmaz', async () => {
    markAvailableForTest()
    const secret = 'ALPA1.GIZLIKODGOVDESI.12345678'
    bridge.handler = (cmd) => (cmd === 'account_view' ? Promise.resolve(view(1)) : Promise.reject({ code: 'rejected', error: 'no-rights' }))
    const r = await redeemFriendCode(secret)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.text).toContain('hakkın yok')
      expect(r.error).toEqual({ code: 'rejected', error: 'no-rights' })
    }
    expect(logs.map((l) => l.msg).join('\n')).not.toContain('GIZLIKOD')

    // Köprü dışı (Tauri'nin kendi) hatası da güvenli bir metne iner.
    bridge.handler = (cmd) => (cmd === 'account_view' ? Promise.resolve(view(1)) : Promise.reject('invalid args `code`'))
    const r2 = await redeemFriendCode(secret)
    expect(!r2.ok && r2.error === null && r2.text.length > 0).toBe(true)
  })

  it('okuma hata verse de sırada bekleyen okuma yapılır', async () => {
    markAvailableForTest()
    const first = deferred<AccountView>()
    let n = 0
    bridge.handler = (cmd) => {
      if (cmd !== 'account_view') return Promise.resolve()
      n++
      return n === 1 ? first.promise.then(() => Promise.reject(new Error('boom'))) : Promise.resolve(view(2, { state: { kind: 'machine-question' } }))
    }
    const p = refresh()
    void refresh()
    first.resolve(view(1))
    await p
    expect(n).toBe(2)
    expect(account.view?.state.kind).toBe('machine-question')
  })

  it('bağlantı ayarı uygulanamazsa kullanıcıya söylenir', async () => {
    markAvailableForTest()
    bridge.handler = (cmd) => (cmd === 'account_view' ? Promise.resolve(view(1, { connect: true })) : Promise.reject(new Error('ipc')))
    setConnect(false)
    await flush()
    await flush()
    expect(account.toasts.some((t) => t.tone === 'error' && t.text.includes('bağlantı ayarı'))).toBe(true)
    // İstenen (ayar) kapalı, uygulanan (görünüm) açık: ekran bu farkı gösterebilir.
    expect(settings.account.connect).toBe(false)
    expect(account.view?.connect).toBe(true)
  })

  it('ad: hesap durumu bilinene kadar beklenir; hesap reddederse yerel ad değişmez', async () => {
    const pending = saveNick('Yeni')
    let done = false
    void pending.then(() => (done = true))
    await flush()
    expect(done).toBe(false)
    bridge.handler = (cmd) => (cmd === 'account_view' ? Promise.resolve(view(1, { nick: 'Alp' })) : Promise.reject({ code: 'nick' }))
    markAvailableForTest()
    await refresh()
    const r = await pending
    expect(r.ok).toBe(false)
    expect(settings.nick).toBe('Alp')
    expect(bridge.calls.some((c) => c.cmd === 'account_set_nick')).toBe(true)
    await expect(accountKnown()).resolves.toBeUndefined()
  })

  it('komut döndüğünde görünüm yenilenmiştir', async () => {
    markAvailableForTest()
    let restored = false
    bridge.handler = async (cmd) => {
      if (cmd === 'account_finish_restore') {
        restored = true
        return undefined
      }
      return view(restored ? 2 : 1, { restorePending: !restored })
    }
    await refresh()
    expect(account.view?.restorePending).toBe(true)
    const r = await finishRestore('restore', '1')
    expect(r.ok).toBe(true)
    expect(account.view?.restorePending).toBe(false)
  })

  it('günlükte kod görünmez (hata ayrıntısı ve ham hata dahil)', async () => {
    expect(redact('bozuk: ALPK1.ses.ornek.com.ABCD-EFGH-IJKL son')).toBe('bozuk: [kod] son')
    expect(redact('x alpa1.QWERTY.12345678, y')).toBe('x [kod] y')
    markAvailableForTest()
    bridge.handler = (cmd) =>
      cmd === 'account_view' ? Promise.resolve(view(1)) : Promise.reject({ code: 'network', detail: 'echo ALPA1.GIZLIGOVDE.12345678' })
    await redeemFriendCode('ALPA1.GIZLIGOVDE.12345678')
    bridge.handler = (cmd) => (cmd === 'account_view' ? Promise.resolve(view(1)) : Promise.reject('invalid args: ALPK1.a.b.GIZLI2'))
    await redeemFriendCode('ALPK1.a.b.GIZLI2')
    handleNotice({ kind: 'error', message: 'oops ALPU1.GIZLI3.00000000' })
    const all = logs.map((l) => l.msg).join('\n')
    expect(all).not.toMatch(/GIZLI/)
    expect(all).toContain('[kod]')
  })
})
