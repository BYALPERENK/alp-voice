// Tabler Icons (MIT) — yalnızca kullanılan simgeler derleme sırasında gömülür.
// SVG metni {@html} ile basılmaz; şekiller ayrıştırılıp Svelte öğeleri olarak çizilir.

import alertTriangle from '@tabler/icons/outline/alert-triangle.svg?raw'
import arrowLeft from '@tabler/icons/outline/arrow-left.svg?raw'
import check from '@tabler/icons/outline/check.svg?raw'
import clipboardText from '@tabler/icons/outline/clipboard-text.svg?raw'
import copy from '@tabler/icons/outline/copy.svg?raw'
import crown from '@tabler/icons/outline/crown.svg?raw'
import headphones from '@tabler/icons/outline/headphones.svg?raw'
import headphonesOff from '@tabler/icons/outline/headphones-off.svg?raw'
import home from '@tabler/icons/outline/home.svg?raw'
import infoCircle from '@tabler/icons/outline/info-circle.svg?raw'
import keyboard from '@tabler/icons/outline/keyboard.svg?raw'
import link from '@tabler/icons/outline/link.svg?raw'
import lock from '@tabler/icons/outline/lock.svg?raw'
import login2 from '@tabler/icons/outline/login-2.svg?raw'
import microphone from '@tabler/icons/outline/microphone.svg?raw'
import microphoneOff from '@tabler/icons/outline/microphone-off.svg?raw'
import minus from '@tabler/icons/outline/minus.svg?raw'
import phoneOff from '@tabler/icons/outline/phone-off.svg?raw'
import playerPlay from '@tabler/icons/outline/player-play.svg?raw'
import playerRecord from '@tabler/icons/outline/player-record.svg?raw'
import playerStop from '@tabler/icons/outline/player-stop.svg?raw'
import plugConnectedX from '@tabler/icons/outline/plug-connected-x.svg?raw'
import refresh from '@tabler/icons/outline/refresh.svg?raw'
import settings from '@tabler/icons/outline/settings.svg?raw'
import square from '@tabler/icons/outline/square.svg?raw'
import sparkles from '@tabler/icons/outline/sparkles.svg?raw'
import squares from '@tabler/icons/outline/squares.svg?raw'
import user from '@tabler/icons/outline/user.svg?raw'
import userPlus from '@tabler/icons/outline/user-plus.svg?raw'
import volume from '@tabler/icons/outline/volume.svg?raw'
import waveSine from '@tabler/icons/outline/wave-sine.svg?raw'
import wifiOff from '@tabler/icons/outline/wifi-off.svg?raw'
import x from '@tabler/icons/outline/x.svg?raw'

const RAW = {
  'alert-triangle': alertTriangle,
  'arrow-left': arrowLeft,
  check,
  'clipboard-text': clipboardText,
  copy,
  crown,
  headphones,
  'headphones-off': headphonesOff,
  home,
  'info-circle': infoCircle,
  keyboard,
  link,
  lock,
  'login-2': login2,
  microphone,
  'microphone-off': microphoneOff,
  minus,
  'phone-off': phoneOff,
  'player-play': playerPlay,
  'player-record': playerRecord,
  'player-stop': playerStop,
  'plug-connected-x': plugConnectedX,
  refresh,
  settings,
  sparkles,
  square,
  squares,
  user,
  'user-plus': userPlus,
  volume,
  'wave-sine': waveSine,
  'wifi-off': wifiOff,
  x,
} as const

export type IconName = keyof typeof RAW

export interface IconNode {
  tag: 'path' | 'circle' | 'rect' | 'line' | 'polyline' | 'ellipse'
  attrs: Record<string, string>
}

const ELEMENT = /<(path|circle|rect|line|polyline|ellipse)\b([^>]*?)\/?>/g
const ATTR = /([a-zA-Z][\w-]*)="([^"]*)"/g

function parse(svg: string): IconNode[] {
  const nodes: IconNode[] = []
  for (const m of svg.matchAll(ELEMENT)) {
    const attrs: Record<string, string> = {}
    for (const a of m[2].matchAll(ATTR)) attrs[a[1]] = a[2]
    if (attrs.stroke === 'none') continue // Tabler'ın görünmez çerçeve yolu
    nodes.push({ tag: m[1] as IconNode['tag'], attrs })
  }
  return nodes
}

export const ICONS = Object.fromEntries(
  Object.entries(RAW).map(([k, v]) => [k, parse(v)]),
) as Record<IconName, IconNode[]>
