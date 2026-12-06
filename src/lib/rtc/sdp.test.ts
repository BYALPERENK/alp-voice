import { describe, expect, it } from 'vitest'
import { MAX_REMOTE_CANDIDATES, SdpError, checkRemoteSdp, refreshCandidate, remoteCandidates } from './sdp'

const BASE = [
  'v=0',
  'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0 1',
  'a=msid-semantic: WMS',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8',
  'c=IN IP4 0.0.0.0',
  'a=candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host generation 0',
  'a=candidate:2 1 udp 1686052607 85.10.20.30 50000 typ srflx raddr 192.168.1.10 rport 50000 generation 0',
  'a=ice-ufrag:abcd',
  'a=ice-pwd:0123456789abcdefghijklmn',
  'a=fingerprint:sha-256 AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89',
  'a=setup:actpass',
  'a=mid:0',
  'a=sendrecv',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=mid:1',
  'a=sctp-port:5000',
]

const sdp = (lines: string[]) => lines.join('\r\n') + '\r\n'

describe('SDP denetimi', () => {
  it('normal ses + veri kanalı SDP kabul edilir', () => {
    expect(checkRemoteSdp(sdp(BASE))).toEqual({ candidates: 2, hasDataChannel: true })
  })

  it('veri kanalı bölümü yoksa reddedilir', () => {
    const i = BASE.findIndex((l) => l.startsWith('m=application'))
    expect(() => checkRemoteSdp(sdp(BASE.slice(0, i)))).toThrow(/veri kanalı/)
  })

  it('reddedilmiş (port 0) veri kanalı kabul edilmez', () => {
    const lines = BASE.map((l) => (l.startsWith('m=application') ? 'm=application 0 UDP/DTLS/SCTP webrtc-datachannel' : l))
    expect(() => checkRemoteSdp(sdp(lines))).toThrow(/veri kanalı reddedilmiş/)
  })

  it('video bölümü reddedilir', () => {
    const lines = [...BASE, 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=mid:2']
    expect(() => checkRemoteSdp(sdp(lines))).toThrow(SdpError)
  })

  it('iki ses bölümü reddedilir', () => {
    const lines = [...BASE, 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:2']
    expect(() => checkRemoteSdp(sdp(lines))).toThrow(/ses bölümü/)
  })

  it('reddedilmiş (port 0) ses kabul edilmez', () => {
    const lines = BASE.map((l) => (l.startsWith('m=audio') ? 'm=audio 0 UDP/TLS/RTP/SAVPF 111' : l))
    expect(() => checkRemoteSdp(sdp(lines))).toThrow(/reddedilmiş/)
  })

  it('aşırı aday sayısı reddedilir', () => {
    const extra = Array.from({ length: MAX_REMOTE_CANDIDATES }, (_, i) => `a=candidate:${i + 10} 1 udp 1 10.0.0.${i % 250} ${1000 + i} typ host`)
    expect(() => checkRemoteSdp(sdp([...BASE.slice(0, 9), ...extra, ...BASE.slice(9)]))).toThrow(/ağ adresi/)
  })

  it('parmak izi, ICE bilgisi ya da DTLS rolü yoksa reddedilir', () => {
    expect(() => checkRemoteSdp(sdp(BASE.filter((l) => !l.startsWith('a=fingerprint'))))).toThrow(/parmak izi/)
    expect(() => checkRemoteSdp(sdp(BASE.filter((l) => !l.startsWith('a=ice-pwd'))))).toThrow(/ICE/)
    expect(() => checkRemoteSdp(sdp(BASE.filter((l) => !l.startsWith('a=setup'))))).toThrow(/DTLS/)
  })

  it('bozuk satır ve kontrol karakteri reddedilir', () => {
    expect(() => checkRemoteSdp(sdp([...BASE, 'merhaba']))).toThrow(/biçim/)
    expect(() => checkRemoteSdp(sdp([...BASE, 'a=x\u0001y']))).toThrow(/kontrol/)
    expect(() => checkRemoteSdp('o=- 1 1 IN IP4 0.0.0.0\r\n')).toThrow(/başlık/)
  })
})

describe('remoteCandidates', () => {
  const sdp = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=candidate:1 1 udp 2113937151 abc.local 50000 typ host generation 0',
    'a=candidate:2 1 udp 1677729535 203.0.113.5 50001 typ srflx raddr 0.0.0.0 rport 0 generation 0',
    'a=candidate:3 1 UDP 1677729535 203.0.113.5 50001 typ srflx raddr 0.0.0.0 rport 0 generation 0',
    'a=mid:0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'a=mid:1',
    'a=candidate:9 1 udp 1 198.51.100.1 1 typ host',
  ].join('\r\n')

  it('ilk bölümün adaylarını tekilleştirerek alır', () => {
    const c = remoteCandidates(sdp)
    expect(c.map((x) => x.candidate.split(' ')[0])).toEqual(['candidate:1', 'candidate:2'])
    expect(c.every((x) => x.sdpMid === '0' && x.sdpMLineIndex === 0)).toBe(true)
  })

  it('foundation yenilenir, gerisi aynı kalır', () => {
    const c = remoteCandidates(sdp)[1].candidate
    expect(refreshCandidate(c, 77)).toBe(c.replace('candidate:2 ', 'candidate:77 '))
  })
})
