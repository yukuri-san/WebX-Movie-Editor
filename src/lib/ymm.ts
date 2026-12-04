// YMM4再現アプリ（仮称 YME）コア型定義・プロジェクト生成
// 設計: workspace/goals/universaloffice-and-webx-web-os/files/ymm4-repro-design.md
// 時間はすべて秒（number, 小数可）。描画は Canvas 2D、プレビューと書き出しで drawFrame を共用する。

export type YmmAspect = '16:9' | '9:16'
export type YmmRes = 360 | 480 | 720 | 1080
export type YmmFps = 20 | 24 | 30

export interface YmmProjectSettings {
  aspect: YmmAspect
  res: YmmRes // 短辺ではなく「p」表記: 16:9なら高さ、9:16なら幅がこの値
  fps: YmmFps
}

export function frameSize(s: YmmProjectSettings): { width: number; height: number } {
  if (s.aspect === '16:9') {
    const height = s.res
    const width = Math.round((height * 16) / 9 / 2) * 2
    return { width, height }
  }
  const width = s.res
  const height = Math.round((width * 16) / 9 / 2) * 2
  return { width, height }
}

// ---------- アイテム ----------
export type YmmItemKind = 'serif' | 'chara' | 'image' | 'text' | 'audio' | 'camera' | 'group'

/** 映像エフェクト（主に WME-Animator で編集する。数値は画面サイズ比） */
export type YmmEffectType = 'shadow' | 'glow' | 'outline' | 'blur' | 'color' | 'invert' | 'shake'
export interface YmmEffect {
  id: string
  type: YmmEffectType
  color?: string // shadow/glow/outline の色
  blur?: number // ぼけ量（画面高さ比）
  x?: number // 影のずれX（画面幅比）
  y?: number // 影のずれY（画面高さ比）
  size?: number // outline の太さ（画面高さ比）/ shake の振幅（画面幅比）
  brightness?: number // color: 1=そのまま
  contrast?: number
  saturate?: number
  hue?: number // 度
}

export interface YmmItemBase {
  id: string
  kind: YmmItemKind
  start: number // 秒
  length: number // 秒
  layer: number // 大きいほど手前
}

/** セリフ：テキスト＋生成音声＋字幕。length は生成音声の尺に連動（未生成時は推定） */
export interface YmmSerifItem extends YmmItemBase {
  kind: 'serif'
  charId: string // キャラ定義（声・立ち絵）の参照
  text: string
  koeEdit: string | null // 読み（音声記号）の手動上書き
  voiceId: string // 'f1' などの Aq1 声 / 'aq2:<phont>' / カスタム声
  speed: number // 50..300
  pitch: number // 50..200 (%)
  intonation?: number // 抑揚 0..200（100=そのまま、0=平坦、200=強調）。未指定は100
  audioOffset?: number // 分割で生まれた後半アイテム用：音声の再生開始位置（秒）
  audioKey: string | null // 生成済みWAVの保存キー（IndexedDB）
  showSubtitle: boolean
  /** 字幕設定（未指定は既定：ゴシック・0.052・白・太字） */
  subFont?: string // '' = ゴシック / 'serif' = 明朝 / それ以外はカスタムフォントID
  subSize?: number // 画面高さに対する割合
  subColor?: string
  subBold?: boolean
}

/** キーフレーム：アイテム内相対時刻 t（秒）での位置・大きさ。easing はこのキーから次のキーへの区間に適用 */
export type YmmEasing = 'linear' | 'smooth' | 'accel' | 'decel' | 'inout' | 'back' | 'bounce' | 'bezier'
export interface YmmKeyframe {
  t: number
  x: number
  y: number
  scale: number
  z?: number // 奥行き（0=そのまま、+で手前・大きく、-で奥・小さく）
  rot?: number // 回転（度）
  opacity?: number // 0..1
  bezier?: [number, number, number, number] // easing='bezier' のときの制御点 (x1, y1, x2, y2)
  easing: YmmEasing
}

/** CSS cubic-bezier 相当：制御点 (x1,y1),(x2,y2) で進行度 x を変換する（y は 0..1 を超えてもよい） */
export function cubicBezierEase(points: [number, number, number, number], x: number): number {
  const [x1, y1, x2, y2] = points
  if (x <= 0) return 0
  if (x >= 1) return 1
  const cx = 3 * x1
  const bx = 3 * (x2 - x1) - cx
  const ax = 1 - cx - bx
  const cy = 3 * y1
  const by = 3 * (y2 - y1) - cy
  const ay = 1 - cy - by
  const sampleX = (t: number) => ((ax * t + bx) * t + cx) * t
  const sampleY = (t: number) => ((ay * t + by) * t + cy) * t
  const sampleDX = (t: number) => (3 * ax * t + 2 * bx) * t + cx
  let t = x
  for (let i = 0; i < 5; i++) {
    const err = sampleX(t) - x
    if (Math.abs(err) < 1e-4) return sampleY(t)
    const d = sampleDX(t)
    if (Math.abs(d) < 1e-4) break
    t -= err / d
  }
  let lo = 0
  let hi = 1
  t = x
  while (hi - lo > 1e-4) {
    if (sampleX(t) < x) lo = t
    else hi = t
    t = (lo + hi) / 2
  }
  return sampleY(t)
}

/** イージング（AviUtlの移動方式相当）：区間の進行度 u(0..1) を変換する */
export function applyEasing(easing: YmmEasing, u: number, bezier?: [number, number, number, number]): number {
  switch (easing) {
    case 'smooth': return u * u * (3 - 2 * u)
    case 'accel': return u * u
    case 'decel': return 1 - (1 - u) * (1 - u)
    case 'inout': return u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2
    case 'back': { const c1 = 1.70158; const c3 = c1 + 1; return 1 + c3 * Math.pow(u - 1, 3) + c1 * Math.pow(u - 1, 2) }
    case 'bezier': return bezier ? cubicBezierEase(bezier, u) : u
    case 'bounce': {
      const n1 = 7.5625; const d1 = 2.75
      if (u < 1 / d1) return n1 * u * u
      if (u < 2 / d1) return n1 * (u -= 1.5 / d1) * u + 0.75
      if (u < 2.5 / d1) return n1 * (u -= 2.25 / d1) * u + 0.9375
      return n1 * (u -= 2.625 / d1) * u + 0.984375
    }
    default: return u
  }
}

/** 立ち絵：画像 or PSD。表情プリセットと口パクを持つ */
export interface YmmCharaItem extends YmmItemBase {
  kind: 'chara'
  charId: string // 口パク連動するセリフのキャラ
  assetKey: string // 画像/PSD の保存キー（IndexedDB）
  isPsd: boolean
  x: number // 0..1（中心基準の相対座標）
  y: number
  scale: number // 画面高さに対する割合 0..2
  z?: number // 奥行き（0=そのまま、+で手前・大きく、-で奥・小さく）
  rot?: number // 回転（度）
  opacity?: number // 0..1（未指定は1）
  fadeIn?: number // フェードイン秒数（0/未指定はなし）
  fadeOut?: number // フェードアウト秒数（0/未指定はなし）
  effects?: YmmEffect[]
  expression: string // 表情プリセット名
  lipSync: boolean // セリフ中に口パクするか
  keyframes?: YmmKeyframe[] // ある場合は x/y/scale より優先
  /** PSDの初期表示レイヤー（パス名一覧）。未指定ならファイルの表示フラグを使う */
  baseLayers?: string[]
  /** 画像立ち絵の差分（複数画像）。variant が表示中の差分名で、assetKey はその実体を指す */
  variants?: { name: string; assetKey: string }[]
  variant?: string
  /** PSD素材の保存キー（差分画像に切り替えても PSD に戻れるように保持） */
  psdKey?: string
}

export interface YmmImageItem extends YmmItemBase {
  kind: 'image'
  assetKey: string
  x: number
  y: number
  scale: number
  z?: number // 奥行き
  rot?: number // 回転（度）
  opacity: number // 0..1
  fadeIn?: number
  fadeOut?: number
  effects?: YmmEffect[]
  keyframes?: YmmKeyframe[]
}

/** 時刻 t におけるアニメーション値（キーフレーム補間・イージング適用） */
export interface YmmAnim { x: number; y: number; z: number; scale: number; rot: number; opacity: number }

export function evalItemAnim(
  it: { x: number; y: number; scale?: number; z?: number; rot?: number; opacity?: number; start: number; keyframes?: YmmKeyframe[] },
  t: number,
): YmmAnim {
  const base: YmmAnim = { x: it.x, y: it.y, z: it.z ?? 0, scale: it.scale ?? 1, rot: it.rot ?? 0, opacity: it.opacity ?? 1 }
  const kfs = it.keyframes
  if (!kfs || kfs.length === 0) return base
  const sorted = [...kfs].sort((a, b) => a.t - b.t)
  const rel = t - it.start
  const norm = (k: YmmKeyframe): YmmAnim => ({ x: k.x, y: k.y, z: k.z ?? base.z, scale: k.scale, rot: k.rot ?? base.rot, opacity: k.opacity ?? base.opacity })
  if (rel <= sorted[0].t) return norm(sorted[0])
  if (rel >= sorted[sorted.length - 1].t) return norm(sorted[sorted.length - 1])
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]
    const b = sorted[i + 1]
    if (rel >= a.t && rel <= b.t) {
      const span = b.t - a.t
      const u = applyEasing(a.easing, span > 0 ? (rel - a.t) / span : 0, a.bezier)
      const A = norm(a)
      const B = norm(b)
      return {
        x: A.x + (B.x - A.x) * u,
        y: A.y + (B.y - A.y) * u,
        z: A.z + (B.z - A.z) * u,
        scale: A.scale + (B.scale - A.scale) * u,
        rot: A.rot + (B.rot - A.rot) * u,
        opacity: A.opacity + (B.opacity - A.opacity) * u,
      }
    }
  }
  return norm(sorted[sorted.length - 1])
}

/** 時刻 t におけるアイテムの位置・大きさ（evalItemAnim の部分集合） */
export function evalItemPos(
  it: { x: number; y: number; scale: number; start: number; keyframes?: YmmKeyframe[] },
  t: number,
): { x: number; y: number; scale: number } {
  const a = evalItemAnim(it, t)
  return { x: a.x, y: a.y, scale: a.scale }
}

export interface YmmTextItem extends YmmItemBase {
  kind: 'text'
  text: string
  x: number
  y: number
  fontSize: number // 画面高さに対する割合
  color: string
  bold: boolean
  font?: string // '' = ゴシック / 'serif' = 明朝 / それ以外はカスタムフォントID
  scale?: number // fontSize への倍率（未指定は1）
  z?: number // 奥行き
  rot?: number // 回転（度）
  opacity?: number // 0..1（未指定は1）
  fadeIn?: number
  fadeOut?: number
  typewriter?: boolean // 1文字ずつ表示（タイプライター）
  effects?: YmmEffect[]
  keyframes?: YmmKeyframe[]
}

/** カメラ制御（AviUtl相当）：有効な時間帯、自分のレイヤーより下（番号が大きい側）のレイヤー全体に効く */
export interface YmmCameraItem extends YmmItemBase {
  kind: 'camera'
  x: number // 注視点（0.5, 0.5 が画面中央）
  y: number
  scale: number // 拡大率（1=等倍）
  z?: number // 奥行きズーム（拡大率へ加算的に効く）
  rot?: number // 回転（度）
  keyframes?: YmmKeyframe[]
}

/** グループ制御（AviUtl相当）：有効な時間帯、自分のレイヤーより下（番号が大きい側）のレイヤー全体をまとめて動かす */
export interface YmmGroupItem extends YmmItemBase {
  kind: 'group'
  x: number // 中心（0.5, 0.5 で無移動）
  y: number
  scale: number
  z?: number
  rot?: number // 回転（度）
  opacity: number // 0..1
  keyframes?: YmmKeyframe[]
}

/** 音声/BGM：ファイル読み込み */
export interface YmmAudioItem extends YmmItemBase {
  kind: 'audio'
  assetKey: string
  name: string
  volume: number // 0..1
  loop: boolean
  fadeIn?: number // 秒
  fadeOut?: number // 秒
  offset?: number // 分割で生まれた後半アイテム用：素材の再生開始位置（秒）
}

export type YmmItem = YmmSerifItem | YmmCharaItem | YmmImageItem | YmmTextItem | YmmAudioItem | YmmCameraItem | YmmGroupItem

// ---------- キャラ定義 ----------
export interface YmmCharaDef {
  id: string
  name: string
  voiceId: string
  speed: number
  pitch: number
  intonation?: number // 抑揚 0..200（未指定は100）
  color: string // タイムライン表示色
  /** PSDパーツ割り当て: パーツ種別 -> レイヤー名リスト（PSDTool方式） */
  psdParts?: Record<string, string[]>
  /** 表情プリセット: 名前 -> 表示するレイヤー名の集合 */
  expressions?: Record<string, string[]>
  /** 口パク用: 口（開）/（閉）に割り当てたレイヤー名 */
  mouthOpen?: string[]
  mouthClosed?: string[]
}

export interface YmmProject {
  id: string
  name: string
  settings: YmmProjectSettings
  items: YmmItem[]
  charas: YmmCharaDef[]
  hiddenLayers?: number[]
  lockedLayers?: number[]
  updatedAt: number
}

let counter = 0
export function ymmUid(): string {
  counter += 1
  return `y${Date.now().toString(36)}${counter.toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
}

export function createProject(name = '無題のプロジェクト'): YmmProject {
  return {
    id: ymmUid(),
    name,
    settings: { aspect: '16:9', res: 720, fps: 30 },
    items: [],
    charas: [
      { id: ymmUid(), name: '霊夢', voiceId: 'f1', speed: 100, pitch: 100, color: '#e5484d' },
      { id: ymmUid(), name: '魔理沙', voiceId: 'f2', speed: 100, pitch: 100, color: '#f5a524' },
    ],
    updatedAt: Date.now(),
  }
}

/** プロジェクト全体の長さ（秒）。最低 5 秒。 */
export function projectDuration(p: YmmProject): number {
  let end = 5
  for (const it of p.items) end = Math.max(end, it.start + it.length)
  return end
}

/** 指定時刻に有効なアイテムをレイヤー順（奥→手前）で返す */
export function activeItems(p: YmmProject, t: number): YmmItem[] {
  return p.items
    .filter((it) => !(p.hiddenLayers ?? []).includes(it.layer))
    .filter((it) => t >= it.start && t < it.start + it.length)
    .sort((a, b) => a.layer - b.layer)
}

/** 口パク：セリフアイテム内では 0.25 秒ごとに開/閉を切り替える */
export const LIP_SYNC_INTERVAL = 0.25
export function mouthOpenAt(itemStart: number, t: number): boolean {
  return Math.floor((t - itemStart) / LIP_SYNC_INTERVAL) % 2 === 0
}
