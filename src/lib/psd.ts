// PSD 読み込み（ag-psd）とレイヤー合成
// 表示の基準は PSD ファイル自体の初期表示（レイヤーの表示/非表示）。
// 表情プリセットは初期表示への追加、口パクはセリフ中の口レイヤー差し替え（別設定）。
import { readPsd } from 'ag-psd'

export interface PsdLayer {
  /** グループを含むパス名（例: 口/開） */
  name: string
  canvas: HTMLCanvasElement | null
  /** canvas に適用済みの縮小率（1=原寸）。left/top は原寸座標のまま */
  canvasScale: number
  left: number
  top: number
  opacity: number // 0..1
  /** PSDファイル内での初期表示状態（グループの非表示も継承） */
  visible: boolean
}

export interface PsdDoc {
  width: number
  height: number
  /** 合成キャンバスの縮小率（読み込み時に決定。1=原寸） */
  scale: number
  /** ファイル順（下→上）。合成時はこの順に描く（下のレイヤーから） */
  layers: PsdLayer[]
  /** ファイル内に保存されている合成済み画像（互換性用）。変換が失敗したときの予備 */
  composite: HTMLCanvasElement | null
}

interface AgLayer {
  name?: string
  left?: number
  top?: number
  opacity?: number
  hidden?: boolean
  children?: AgLayer[]
  imageData?: { width: number; height: number; data: Uint8ClampedArray | Uint16Array | Float32Array }
  canvas?: HTMLCanvasElement
}

function layerCanvas(l: AgLayer): HTMLCanvasElement | null {
  // imageData があればそれを正とする（canvas は環境によって空のことがあるため）。
  // 16bit / 32bit(float) の PSD にも対応して 8bit へ変換する。
  if (l.imageData && l.imageData.width > 0 && l.imageData.height > 0) {
    const { width, height, data } = l.imageData
    const cv = document.createElement('canvas')
    cv.width = width
    cv.height = height
    const ctx = cv.getContext('2d')
    if (!ctx) return null
    let u8: Uint8ClampedArray<ArrayBuffer>
    if (data instanceof Uint8ClampedArray) {
      u8 = new Uint8ClampedArray(data)
    } else {
      u8 = new Uint8ClampedArray(data.length)
      if (data instanceof Uint16Array) {
        for (let i = 0; i < data.length; i++) u8[i] = data[i] >>> 8
      } else if (data instanceof Float32Array) {
        for (let i = 0; i < data.length; i++) u8[i] = Math.max(0, Math.min(255, Math.round(data[i] * 255)))
      } else {
        u8.set(data as unknown as ArrayLike<number>)
      }
    }
    if (u8.length !== width * height * 4) return null
    ctx.putImageData(new ImageData(u8, width, height), 0, 0)
    return cv
  }
  if (l.canvas && l.canvas.width > 0 && l.canvas.height > 0) return l.canvas
  return null
}

function flatten(layers: AgLayer[], prefix: string, out: PsdLayer[], parentHidden = false) {
  for (const l of layers) {
    const name = prefix ? `${prefix}/${l.name ?? ''}` : (l.name ?? '')
    const hidden = parentHidden || !!l.hidden
    if (l.children && l.children.length > 0) {
      flatten(l.children, name, out, hidden)
    } else {
      out.push({
        name,
        canvas: layerCanvas(l),
        canvasScale: 1,
        left: l.left ?? 0,
        top: l.top ?? 0,
        // ag-psd の opacity は 0..1（psdReader が /0xff 済み）。0..255 前提で割ると全レイヤーが透明になる
        opacity: Math.max(0, Math.min(1, l.opacity ?? 1)),
        visible: !hidden,
      })
    }
  }
}

/** PSD 全体の合成済み画像（互換性用に保存されているもの）をキャンバスで得る */
function compositeCanvas(psd: { canvas?: HTMLCanvasElement; imageData?: AgLayer['imageData'] }): HTMLCanvasElement | null {
  if (psd.imageData) return layerCanvas({ imageData: psd.imageData })
  if (psd.canvas && psd.canvas.width > 0 && psd.canvas.height > 0) return psd.canvas
  return null
}

/**
 * 合成キャンバスの最大辺。iOS Safari にはキャンバス面積・総メモリの上限があり、
 * 大きなキャンバス（2048×2048等）を何十枚も保持・描画すると合成が丸ごと無効化される。
 * そのため読み込み時点でレイヤー画像自体をこのサイズまで縮小して保持する。
 */
const COMPOSITE_MAX_SIDE = 1024

/** キャンバスを縮小する。縮小で絵が化けた場合は元のキャンバスを返す（安全側） */
function scaleCanvas(cv: HTMLCanvasElement, s: number): HTMLCanvasElement {
  const w = Math.max(1, Math.round(cv.width * s))
  const h = Math.max(1, Math.round(cv.height * s))
  if (w === cv.width && h === cv.height) return cv
  const out = document.createElement('canvas')
  out.width = w
  out.height = h
  const ctx = out.getContext('2d')
  if (!ctx) return cv
  try { ctx.drawImage(cv, 0, 0, w, h) } catch { return cv }
  if (canvasHasPixels(cv) && !canvasHasPixels(out)) return cv
  return out
}

/** 大きな PSD はレイヤー画像を読み込み時に縮小しておく（iOS のキャンバス上限対策） */
function scaleDoc(doc: PsdDoc): PsdDoc {
  const m = Math.max(doc.width, doc.height)
  const s = m > COMPOSITE_MAX_SIDE ? COMPOSITE_MAX_SIDE / m : 1
  doc.scale = s
  if (s >= 1) return doc
  for (const l of doc.layers) {
    if (!l.canvas || l.canvas.width === 0) continue
    const before = l.canvas.width
    l.canvas = scaleCanvas(l.canvas, s)
    l.canvasScale = l.canvas.width / before
  }
  if (doc.composite) doc.composite = scaleCanvas(doc.composite, s)
  return doc
}

function compositeOnlyDoc(psd: { width: number; height: number; canvas?: HTMLCanvasElement; imageData?: AgLayer['imageData'] }): PsdDoc | null {
  const comp = compositeCanvas(psd)
  if (!comp) return null
  return scaleDoc({
    width: psd.width, height: psd.height, scale: 1,
    layers: [{ name: '全体（合成済み）', canvas: comp, canvasScale: 1, left: 0, top: 0, opacity: 1, visible: true }],
    composite: comp,
  })
}

/**
 * PSD バイト列を解析してレイヤー一覧を得る。
 * レイヤー画像が取れない／解析が失敗する場合は、ファイル内の合成済み画像を
 * 1枚レイヤーとして返すフォールバック付き（表示だけは必ずできるようにする）。
 */
export function loadPsdDoc(buf: ArrayBuffer): PsdDoc {
  type RawPsd = {
    width: number; height: number; children?: AgLayer[]
    canvas?: HTMLCanvasElement; imageData?: AgLayer['imageData']
  }
  let psd: RawPsd | null = null
  try {
    psd = readPsd(buf, { useImageData: true, skipThumbnail: true }) as unknown as RawPsd
  } catch { psd = null }
  if (psd) {
    const layers: PsdLayer[] = []
    flatten(psd.children ?? [], '', layers)
    if (layers.some((l) => l.canvas)) {
      return scaleDoc({ width: psd.width, height: psd.height, scale: 1, layers, composite: compositeCanvas(psd) })
    }
    const fallback = compositeOnlyDoc(psd)
    if (fallback) return fallback
    return scaleDoc({ width: psd.width, height: psd.height, scale: 1, layers, composite: null })
  }
  // 解析自体が失敗：レイヤー画像をスキップして合成済み画像だけ読む
  const psd2 = readPsd(buf, { useImageData: true, skipThumbnail: true, skipLayerImageData: true }) as unknown as RawPsd
  const fallback = compositeOnlyDoc(psd2)
  if (!fallback) throw new Error('PSDを読み込めませんでした')
  return fallback
}

/** キャンバスに不透明なピクセルがあるかを小さく縮小して調べる */
function canvasHasPixels(cv: HTMLCanvasElement): boolean {
  try {
    const S = 32
    const t = document.createElement('canvas')
    t.width = S; t.height = S
    const tctx = t.getContext('2d')
    if (!tctx) return true // 調べられない場合はあるものとして扱う
    tctx.drawImage(cv, 0, 0, S, S)
    const d = tctx.getImageData(0, 0, S, S).data
    for (let i = 3; i < d.length; i += 16) if (d[i] > 10) return true
    return false
  } catch {
    return true
  }
}

/** レイヤーだけを合成する（フォールバックなし）。レイヤー画像は読み込み時に縮小済み */
function renderLayersRaw(doc: PsdDoc, visible: ReadonlySet<string>): HTMLCanvasElement {
  const s = doc.scale
  const cv = document.createElement('canvas')
  cv.width = Math.max(1, Math.round(doc.width * s))
  cv.height = Math.max(1, Math.round(doc.height * s))
  const ctx = cv.getContext('2d')
  if (!ctx) return cv
  // layers はファイル順（下→上）なので、そのままの順で描く（下のレイヤーから）
  for (let i = 0; i < doc.layers.length; i++) {
    const l = doc.layers[i]
    if (!l.canvas || l.canvas.width === 0 || l.canvas.height === 0 || !visible.has(l.name)) continue
    const k = s / (l.canvasScale || 1)
    try {
      ctx.save()
      ctx.globalAlpha = l.opacity
      ctx.drawImage(l.canvas, l.left * s, l.top * s, l.canvas.width * k, l.canvas.height * k)
      ctx.restore()
    } catch { /* 壊れたレイヤー1枚で合成全体を落とさない */ }
  }
  return cv
}

/**
 * レイヤー合成がこの環境で効いているか。
 * 表示レイヤー自体には絵があるのに合成結果が真っ透明なら「効いていない」（＝合成済み画像で代用中）。
 */
export function psdLayerCompositeBlank(doc: PsdDoc, visible: ReadonlySet<string>): boolean {
  if (!doc.composite) return false
  const anyPixels = doc.layers.some((l) => l.canvas && visible.has(l.name) && canvasHasPixels(l.canvas))
  if (!anyPixels) return false
  return !canvasHasPixels(renderLayersRaw(doc, visible))
}

/** 指定したレイヤー名の集合だけを合成したキャンバスを返す */
export function renderPsdComposite(doc: PsdDoc, visible: ReadonlySet<string>): HTMLCanvasElement {
  const cv = renderLayersRaw(doc, visible)
  // 変換の失敗対策：表示レイヤー自体には絵があるのに合成結果が真っ透明なら、
  // ファイル内の合成済み画像で代用する（環境によって drawImage 合成が化ける場合がある）
  if (doc.composite && !canvasHasPixels(cv)) {
    const anyVisibleHasPixels = doc.layers.some((l) => l.canvas && visible.has(l.name) && canvasHasPixels(l.canvas))
    if (anyVisibleHasPixels) {
      const out = document.createElement('canvas')
      out.width = cv.width
      out.height = cv.height
      const octx = out.getContext('2d')
      if (octx) {
        octx.drawImage(doc.composite, 0, 0, out.width, out.height)
        return out
      }
    }
  }
  return cv
}
