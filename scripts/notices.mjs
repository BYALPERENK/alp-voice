// Generates THIRD-PARTY-NOTICES.txt: license notices of everything compiled into alp-voice.exe.
//   - Web: npm packages whose code ends up in the frontend bundle (from an actual vite build).
//   - gtcrn.wasm: the components it is built from (texts kept in third-party/, sources in third-party/README.md).
//   - Rust: crates linked into the Windows release binary (cargo tree, normal edges, no proc-macros),
//     the Rust standard library, and native libraries linked in by crates (WebView2 loader).
// Run: node scripts/notices.mjs          (writes the file)
//      node scripts/notices.mjs --check  (fails if the file is out of date; for CI)
// No dependencies beyond vite (already a dev dependency), cargo and rustc.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = path.join(root, 'THIRD-PARTY-NOTICES.txt')
const TARGET = 'x86_64-pc-windows-msvc'
const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense|copyright)([-._].*)?$/i

/** Components inside @sapphi-red/web-noise-suppressor's gtcrn.wasm (gtcrn-wasm's build/build-wasm.sh). */
const EMBEDDED = [
  { name: 'GTCRN (model and weights)', license: 'MIT', url: 'https://github.com/Xiaobin-Rong/gtcrn', file: 'gtcrn.LICENSE.txt' },
  { name: 'gtcrn-wasm', license: 'MIT', url: 'https://github.com/sapphi-red/gtcrn-wasm', file: 'gtcrn-wasm.LICENSE.txt' },
  { name: 'onnx2c (generated code)', license: 'onnx2c license', url: 'https://github.com/kraiskil/onnx2c', file: 'onnx2c.LICENSE.txt' },
  { name: 'PFFFT', license: 'BSD-like (FFTPACK)', url: 'https://github.com/marton78/pffft', file: 'pffft.LICENSE.txt' },
  { name: 'Emscripten runtime (emmalloc)', license: 'MIT OR NCSA', url: 'https://github.com/emscripten-core/emscripten', file: 'emscripten.LICENSE.txt' },
  { name: 'musl libc (parts compiled in by Emscripten)', license: 'MIT', url: 'https://musl.libc.org', file: 'musl.COPYRIGHT.txt' },
]

/** Native code linked into the exe that is not a crate of its own. */
const NATIVE = [
  {
    name: 'Microsoft Edge WebView2 SDK: WebView2LoaderStatic.lib (via webview2-com-sys)',
    license: 'BSD-3-Clause',
    url: 'https://www.nuget.org/packages/Microsoft.Web.WebView2',
    file: 'webview2-sdk.LICENSE.txt',
  },
]

/** Crates published without their license file: the text from their repository, kept in third-party/. */
const CRATE_TEXTS = {
  'alloc-stdlib': 'rust-alloc-no-stdlib.LICENSE.txt', // same repository and license as alloc-no-stdlib
  'webview2-com': 'webview2-rs.LICENSE.txt',
  'webview2-com-sys': 'webview2-rs.LICENSE.txt',
}

/** Words every text of a license contains; used to check that "A AND B" really has both texts. */
const MARKERS = {
  MIT: /Permission is hereby granted/,
  'Apache-2.0': /Apache License/,
  'BSD-3-Clause': /Redistribution and use in source and binary forms/,
}

const read = (f) => fs.readFileSync(f, 'utf8').replace(/\r\n?/g, '\n').trim()
const third = (file) => path.join(root, 'third-party', file)
const licenseFiles = (dir) =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && LICENSE_FILE.test(e.name))
    .map((e) => path.join(dir, e.name))
    .sort()

/** SPDX-ish expression → alternatives (each a list of ids that all apply). Cargo's old "A/B" means "A OR B". */
function alternatives(expr) {
  return expr
    .replace(/\//g, ' OR ')
    .replace(/[()]/g, ' ')
    .split(/\s+OR\s+/)
    .map((a) => a.split(/\s+AND\s+/).map((s) => s.trim()))
}

/**
 * Texts to reproduce for one package, and the license chosen. Where MIT alone is one of the choices it is
 * used; otherwise every license file is kept. NOTICE and COPYRIGHT files are always kept (Apache-2.0 §4d;
 * some crates state their copyright holders only there).
 */
function pickTexts(name, dir, expr) {
  const files = licenseFiles(dir)
  const keep = files.filter((f) => /^(notice|copyright)/i.test(path.basename(f)))
  const licenses = files.filter((f) => !keep.includes(f))
  const alts = alternatives(expr)
  if (alts.length > 1 && alts.some((a) => a.length === 1 && a[0] === 'MIT')) {
    const mit =
      licenses.find((f) => /(^|[-_.])mit([-_.]|$)/i.test(path.basename(f))) ??
      licenses.find((f) => MARKERS.MIT.test(read(f)) && !/Apache License|MIT No Attribution/.test(read(f)))
    if (mit) return { texts: [mit, ...keep], chosen: 'MIT' }
  }
  const texts = [...licenses, ...keep]
  // (No files at all: the caller supplies the text from the repository, or fails.)
  if (alts.length === 1 && texts.length > 0) {
    const all = texts.map(read).join('\n')
    for (const id of alts[0]) if (MARKERS[id] && !MARKERS[id].test(all)) throw new Error(`${name}: "${expr}" needs the ${id} text, not found`)
  }
  return { texts, chosen: '' }
}

// ---------- Rust ----------
function rustPackages() {
  const cwd = path.join(root, 'src-tauri')
  const opts = { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  const tree = execFileSync('cargo', ['tree', '--locked', '-e', 'normal,no-proc-macro', '--target', TARGET, '--prefix', 'none', '-f', '{p}|{l}'], opts)
  const meta = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--format-version', '1', '--filter-platform', TARGET], opts))
  const pkgs = new Map(meta.packages.map((p) => [`${p.name} ${p.version}`, p]))
  const self = meta.packages.find((p) => p.id === meta.resolve.root)?.name
  const seen = new Map()
  for (const line of tree.split('\n')) {
    const m = /^(\S+) v(\S+)(?: \(.*\))?(?: \(\*\))?\|(.*)$/.exec(line.trim())
    if (!m || m[1] === self) continue
    const [, name, version, expr] = m
    const key = `${name} ${version}`
    if (seen.has(key)) continue
    const p = pkgs.get(key)
    if (!p) throw new Error(`no manifest for ${key}`)
    if (p.source === null) continue // our own crate in this repository (path dependency)
    const dir = path.dirname(p.manifest_path)
    let { texts, chosen } = pickTexts(name, dir, expr || '')
    if (!expr && p.license_file) texts = [path.resolve(dir, p.license_file)]
    if (texts.length === 0 && CRATE_TEXTS[name]) texts = [third(CRATE_TEXTS[name])]
    // MPL-2.0 §3.2(a): tell recipients where the source of the covered files is (unmodified crate).
    const source = /MPL/.test(expr) ? `https://static.crates.io/crates/${name}/${name}-${version}.crate` : ''
    seen.set(key, { name, version, license: expr || 'see license file', chosen, url: `https://crates.io/crates/${name}`, source, texts })
  }
  return [...seen.values()]
}

function rustStd() {
  const v = /^rustc (\S+)/.exec(execFileSync('rustc', ['-V'], { encoding: 'utf8' }))?.[1] ?? ''
  return [{ name: 'Rust standard library', version: v, license: 'Apache-2.0 OR MIT', chosen: 'MIT', url: 'https://www.rust-lang.org', texts: [third('rust-std.LICENSE.txt')] }]
}

// ---------- Web ----------
function packageRoot(id) {
  const p = id.replace(/\\/g, '/').replace(/[?#].*$/, '')
  const i = p.lastIndexOf('/node_modules/')
  if (i < 0) return null
  const rest = p.slice(i + '/node_modules/'.length).split('/')
  const name = rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0]
  return { name, dir: p.slice(0, i) + '/node_modules/' + name }
}

async function webPackages() {
  const { build } = await import('vite')
  const ids = new Set()
  await build({
    root,
    configFile: path.join(root, 'vite.config.ts'),
    logLevel: 'warn',
    build: { write: false },
    plugins: [
      {
        name: 'collect-modules',
        generateBundle(_, bundle) {
          for (const chunk of Object.values(bundle)) {
            if (chunk.type !== 'chunk') continue
            for (const [id, m] of Object.entries(chunk.modules)) if (m.renderedLength > 0) ids.add(id)
          }
        },
      },
    ],
  })
  const pkgs = new Map()
  for (const id of ids) {
    // vite's own runtime helpers (e.g. \0vite/preload-helper) are vite code.
    const r = id.startsWith('\0vite/') ? packageRoot(path.join(root, 'node_modules/vite/x')) : packageRoot(id)
    if (!r || pkgs.has(r.name)) continue
    const pj = JSON.parse(fs.readFileSync(path.join(r.dir, 'package.json'), 'utf8'))
    const expr = typeof pj.license === 'string' ? pj.license : (pj.license?.type ?? '')
    let { texts, chosen } = pickTexts(r.name, r.dir, expr)
    // vite's LICENSE.md also carries the licenses of the packages bundled into vite itself; only vite's
    // own runtime helpers reach our bundle, so only its core part applies.
    if (r.name === 'vite') texts = texts.map((f) => ({ text: read(f).split(/\n# Licenses of bundled dependencies/)[0].trim() }))
    pkgs.set(r.name, { name: r.name, version: pj.version, license: expr, chosen, url: `https://www.npmjs.com/package/${r.name}`, texts })
  }
  return [...pkgs.values()]
}

// ---------- output ----------
const label = (p) => `${p.name}${p.version ? ' ' + p.version : ''}`
/** Every line of the file fits in this many characters (only line breaks change, never words). */
const WIDTH = 80

/**
 * Wraps a long line at spaces. Continuation lines keep the line's indentation, and under a list item
 * ("- ", "* ", "1. ", "(a) ") they line up with the item's text. A single word longer than the width
 * (a long URL) stays whole on its own line.
 */
function wrap(line) {
  line = line.replace(/\t/g, '    ').replace(/\s+$/, '')
  if (line.length <= WIDTH) return [line]
  const head = /^\s*(?:[-*•]\s+|\d+[.)]\s+|\([a-z0-9]+\)\s+)?/i.exec(line)?.[0] ?? ''
  const hang = head.length <= WIDTH / 3 ? ' '.repeat(head.length) : (/^\s*/.exec(line)?.[0] ?? '')
  const lines = []
  let cur = head
  for (const word of line.slice(head.length).split(/ +/).filter(Boolean)) {
    const base = lines.length === 0 ? head : hang
    if (cur.length > base.length && cur.length + 1 + word.length > WIDTH) {
      lines.push(cur)
      cur = hang + word
    } else cur += (cur.length > base.length ? ' ' : '') + word
  }
  lines.push(cur)
  return lines
}

function render(groups) {
  const all = groups.flatMap((g) => g.items)
  const missing = all.filter((p) => p.texts.length === 0)
  if (missing.length) throw new Error(`no license text found for: ${missing.map(label).join(', ')}`)

  const out = [
    'alp voice: third-party notices',
    '',
    'alp voice includes the third-party software listed below. Each component is',
    'provided under its own license, reproduced in full in the second part; where a',
    'component offers a choice of licenses, the one used here is shown after "->".',
    'Generated by scripts/notices.mjs from the release build; do not edit by hand.',
    '',
  ]
  for (const g of groups) {
    out.push(`== ${g.title} (${g.items.length}) ==`, '')
    for (const p of g.items) {
      out.push(`  ${label(p)}  [${p.license}${p.chosen ? ' -> ' + p.chosen : ''}]`, `      ${p.url}`)
      if (p.source) out.push(`      source code: ${p.source}`)
    }
    out.push('')
  }
  out.push('== License texts ==', '')
  // Identical texts are printed once, with the list of components they apply to.
  const byText = new Map()
  for (const p of all) {
    let text = p.texts.map((f) => (typeof f === 'string' ? read(f) : f.text)).join('\n\n-----\n\n')
    if (p.source) text = `Source code of ${label(p)} (unmodified): ${p.source}\n\n${text}`
    const list = byText.get(text) ?? []
    list.push(label(p))
    byText.set(text, list)
  }
  for (const [text, names] of byText) out.push('-'.repeat(72), ...names.map((n) => `  ${n}`), '-'.repeat(72), '', text, '')
  return out
    .flatMap((l) => l.split('\n'))
    .flatMap(wrap)
    .join('\n')
}

const byName = (a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en')
const local = (list) => list.map((e) => ({ version: '', chosen: '', ...e, texts: [third(e.file)] }))
const text = render([
  { title: 'Frontend (npm packages in the bundled user interface)', items: (await webPackages()).sort(byName) },
  { title: 'Inside gtcrn.wasm (AI noise suppression)', items: local(EMBEDDED) },
  { title: 'Rust crates linked into alp-voice.exe', items: rustPackages().sort(byName) },
  { title: 'Rust toolchain and native libraries linked into alp-voice.exe', items: [...rustStd(), ...local(NATIVE)] },
])

if (process.argv.includes('--check')) {
  // Satır sonu farkı (Windows'ta CRLF'ye çevrilmiş çekim) içerik farkı sayılmaz.
  const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') : ''
  if (cur !== text) {
    console.error('THIRD-PARTY-NOTICES.txt is out of date: run `node scripts/notices.mjs`.')
    process.exit(1)
  }
  console.log('THIRD-PARTY-NOTICES.txt is up to date.')
} else {
  fs.writeFileSync(OUT, text)
  console.log(`wrote ${path.relative(root, OUT)} (${(text.length / 1024).toFixed(0)} KB)`)
}
