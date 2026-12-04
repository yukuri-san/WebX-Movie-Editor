// フレーム準備レイヤー：プロジェクト＋時刻から「描くべきスプライト列」を作る。
// WebGL / WebGPU レンダラーが共有する。見た目の意味は従来版 drawWmeFrame と揃えてある。
// 色調補正・色反転はシェーダーで処理し、影・グロー・縁取り・ぼかし等の重いエフェクトは
// 2Dキャンバスへ事前描画してテクスチャ化する（静止アイテムはキャッシュが効く）。

import {
  YmmProject, YmmItem, YmmEffect,
  activeItems, evalItemAnim, frameSize,
} from './ymm'
import { fontFamilyOf } from './fonts'

export type ImgLike = CanvasImageSource & { width: number; height: number }

export interface ColorAdj { brightness: number; contrast: number; saturate: number; hueDeg: number; invert: number }

export interface Sprite {
  source: ImgLike
  /** フレーム座標（px）での4隅：TL, TR, BR, BL の x,y ×4 */
  corners: number[]
  opacity: number
  color: ColorAdj | null
}

export interface PreparedFrame { width: number; height: number; bg: string; sprites: Sprite[] }

// ---------- アフィン行列 [a,b,c,d,e,f] ----------
type Mat = [number, number, number, number, number, number]
const IDENT: Mat = [1, 0, 0, 1, 0, 0]
function matMul(m1: Mat, m2: Mat): Mat {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ]
}
const matT = (x: number, y: number): Mat => [1, 0, 0, 1, x, y]
const matR = (deg: number): Mat => {
  const r = (deg * Math.PI) / 180
  const c = Math.cos(r), s = Math.sin(r)
  return [c, s, -s, c, 0, 0]
}
const matS = (k: number): Mat => [k, 0, 0, k, 0, 0]
function applyMat(m: Mat, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}
function rectCorners(m: Mat, x: number, y: number, w: number, h: number): number[] {
  const pts: number[] = []
  for (const [px, py] of [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]) {
    const [qx, qy] = applyMat(m, px, py)
    pts.push(qx, qy)
  }
  return pts
}

// ---------- 従来版と共通の小物（drawWmeFrame と同じ意味） ----------
function fadeFactor(it: { start: number; length: number; fadeIn?: number; fadeOut?: number }, t: number): number {
  let a = 1
  const rel = t - it.start
  if (it.fadeIn && it.fadeIn > 0) a = Math.min(a, Math.max(0, rel / it.fadeIn))
  if (it.fadeOut && it.fadeOut > 0) a = Math.min(a, Math.max(0, (it.length - rel) / it.fadeOut))
  return a
}

function buildFxFilter(fx: YmmEffect[], H: number): string | undefined {
  const parts: string[] = []
  for (const e of fx) {
    if (e.type === 'blur') parts.push(`blur(${Math.max(0, (e.blur ?? 0.01) * H).toFixed(1)}px)`)
    else if (e.type === 'color') parts.push(`brightness(${e.brightness ?? 1}) contrast(${e.contrast ?? 1}) saturate(${e.saturate ?? 1}) hue-rotate(${e.hue ?? 0}deg)`)
    else if (e.type === 'invert') parts.push('invert(1)')
  }
  return parts.length > 0 ? parts.join(' ') : undefined
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = []
  for (const rawLine of text.split('\n')) {
    let cur = ''
    for (const ch of rawLine) {
      if (ctx.measureText(cur + ch).width > maxWidth && cur) { lines.push(cur); cur = ch }
      else cur += ch
    }
    lines.push(cur)
  }
  return lines
}

function shakeOffset(fx: YmmEffect[], t: number, W: number, H: number): [number, number] {
  const shakeFx = fx.find((e) => e.type === 'shake')
  if (!shakeFx) return [0, 0]
  const n = Math.floor(t * 24)
  const h1 = Math.sin(n * 127.1) * 43758.5453
  const h2 = Math.sin(n * 311.7) * 12543.123
  return [((h1 - Math.floor(h1)) - 0.5) * 2 * (shakeFx.size ?? 0.01) * W, ((h2 - Math.floor(h2)) - 0.5) * 2 * (shakeFx.size ?? 0.01) * H]
}

function colorAdjOf(fx: YmmEffect[]): ColorAdj | null {
  let adj: ColorAdj | null = null
  for (const e of fx) {
    if (e.type === 'color') {
      adj = adj ?? { brightness: 1, contrast: 1, saturate: 1, hueDeg: 0, invert: 0 }
      adj.brightness = e.brightness ?? 1
      adj.contrast = e.contrast ?? 1
      adj.saturate = e.saturate ?? 1
      adj.hueDeg = e.hue ?? 0
    } else if (e.type === 'invert') {
      adj = adj ?? { brightness: 1, contrast: 1, saturate: 1, hueDeg: 0, invert: 0 }
      adj.invert = 1
    }
  }
  return adj
}

const fxSig = (fx: YmmEffect[]) => JSON.stringify(fx)

export class FramePrep {
  private cache = new Map<string, HTMLCanvasElement>()
  private scratch: CanvasRenderingContext2D | null = null
  private imgIds = new WeakMap<object, number>()
  private imgIdSeq = 1

  private imgId(img: object): number {
    let id = this.imgIds.get(img)
    if (!id) { id = this.imgIdSeq++; this.imgIds.set(img, id) }
    return id
  }

  private measureCtx(): CanvasRenderingContext2D {
    if (!this.scratch) {
      const cv = document.createElement('canvas')
      this.scratch = cv.getContext('2d')
    }
    return this.scratch as CanvasRenderingContext2D
  }

  private cached(key: string, make: () => HTMLCanvasElement): HTMLCanvasElement {
    const hit = this.cache.get(key)
    if (hit) return hit
    const cv = make()
    ;(cv as unknown as { __wmeStatic?: boolean }).__wmeStatic = true // 内容が変わらないキャンバス（テクスチャ再送を省略できる）
    if (this.cache.size > 48) this.cache.clear()
    this.cache.set(key, cv)
    return cv
  }

  /** カメラ／グループ制御の合成行列と不透明度倍率（従来版 applyControls と同じ） */
  private controlsMatrix(controls: YmmItem[], target: YmmItem, t: number, W: number, H: number): { m: Mat; alpha: number } {
    let m: Mat = IDENT
    let alpha = 1
    for (const c of controls) {
      if (c.kind !== 'camera' && c.kind !== 'group') continue
      if (c.layer >= target.layer) continue
      const a = evalItemAnim(c, t)
      const zoom = Math.max(0.05, a.scale * (1 + a.z))
      let cm: Mat = matMul(matT(W / 2, H / 2), matMul(matR(a.rot), matS(zoom)))
      if (c.kind === 'camera') {
        cm = matMul(cm, matT(-a.x * W, -a.y * H))
      } else {
        cm = matMul(cm, matT(-W / 2 + (a.x - 0.5) * W, -H / 2 + (a.y - 0.5) * H))
        alpha *= a.opacity
      }
      m = matMul(m, cm)
    }
    return { m, alpha }
  }

  prepare(project: YmmProject, t: number, images: Map<string, ImgLike>): PreparedFrame {
    const { width: W, height: H } = frameSize(project.settings)
    const items = activeItems(project, t)
    const controls = items.filter((i) => i.kind === 'camera' || i.kind === 'group')
    const sprites: Sprite[] = []

    for (const it of items) {
      if (it.kind === 'chara' || it.kind === 'image') {
        const img = images.get(it.assetKey)
        const pos = evalItemAnim(it, t)
        const fx = it.effects ?? []
        const f = Math.max(0.05, 1 + pos.z)
        let ax = W / 2 + (pos.x * W - W / 2) * f
        let ay = H / 2 + (pos.y * H - H / 2) * f
        const [shx, shy] = shakeOffset(fx, t, W, H)
        ax += shx; ay += shy
        const h = pos.scale * H * f
        const { m: cm, alpha: cAlpha } = this.controlsMatrix(controls, it, t, W, H)
        const base = matMul(cm, matMul(matT(ax, ay - h / 2), matR(pos.rot)))
        const opacity = pos.opacity * cAlpha * fadeFactor(it, t)
        if (opacity <= 0) continue
        const heavy = fx.some((e) => e.type === 'shadow' || e.type === 'glow' || e.type === 'outline' || e.type === 'blur')
        if (!img) {
          const w = h * 0.62
          const label = it.kind === 'chara' ? (project.charas.find((c) => c.id === it.charId)?.name ?? '立ち絵') : '画像'
          const key = `ph|${Math.round(w)}x${Math.round(h)}|${label}`
          const cv = this.cached(key, () => {
            const c = document.createElement('canvas')
            c.width = Math.max(2, Math.round(w)); c.height = Math.max(2, Math.round(h))
            const x = c.getContext('2d') as CanvasRenderingContext2D
            x.fillStyle = 'rgba(255,255,255,0.08)'
            x.strokeStyle = 'rgba(255,255,255,0.35)'
            x.beginPath(); x.roundRect(0, 0, c.width, c.height, 12); x.fill(); x.stroke()
            x.fillStyle = 'rgba(255,255,255,0.6)'
            x.font = `bold ${Math.round(H * 0.03)}px sans-serif`
            x.textAlign = 'center'; x.textBaseline = 'middle'
            x.fillText(`🖼 ${label}`, c.width / 2, c.height / 2)
            return c
          })
          sprites.push({ source: cv, corners: rectCorners(base, -w / 2, -h / 2, w, h), opacity, color: null })
        } else if (heavy) {
          const w = (img.width / img.height) * h
          const shadowFx = fx.find((e) => e.type === 'shadow')
          const glowFx = fx.find((e) => e.type === 'glow')
          const shFx = shadowFx ?? glowFx
          const outlineFx = fx.find((e) => e.type === 'outline')
          const blurPx = Math.max(0, ...fx.filter((e) => e.type === 'blur').map((e) => (e.blur ?? 0.01) * H))
          const shBlur = shFx ? (shFx.blur ?? 0.02) * H : 0
          const shOff = shadowFx ? Math.max(Math.abs((shadowFx.x ?? 0.008) * W), Math.abs((shadowFx.y ?? 0.008) * H)) : 0
          const ow = outlineFx ? Math.max(1, (outlineFx.size ?? 0.006) * H) : 0
          const pad = Math.min(280, Math.ceil(Math.max(blurPx * 2.5, shBlur * 1.8 + shOff, ow * 2)) + 4)
          const key = `fx|${this.imgId(img)}|${Math.round(w)}x${Math.round(h)}|${fxSig(fx)}|${H}`
          const cv = this.cached(key, () => {
            const c = document.createElement('canvas')
            c.width = Math.max(2, Math.round(w + pad * 2)); c.height = Math.max(2, Math.round(h + pad * 2))
            const x = c.getContext('2d') as CanvasRenderingContext2D
            const filterStr = buildFxFilter(fx, H)
            if (filterStr) x.filter = filterStr
            if (shFx) {
              x.shadowColor = shFx.color ?? (shadowFx ? 'rgba(0,0,0,0.65)' : '#ffffff')
              x.shadowBlur = shBlur
              if (shadowFx) { x.shadowOffsetX = (shFx.x ?? 0.008) * W; x.shadowOffsetY = (shFx.y ?? 0.008) * H }
            }
            if (outlineFx) {
              x.save()
              x.shadowColor = outlineFx.color ?? '#000000'
              x.shadowBlur = 0
              for (const [ox, oy] of [[ow, 0], [-ow, 0], [0, ow], [0, -ow]]) { x.shadowOffsetX = ox; x.shadowOffsetY = oy; x.drawImage(img, pad, pad, w, h) }
              x.restore()
            }
            x.drawImage(img, pad, pad, w, h)
            return c
          })
          sprites.push({ source: cv, corners: rectCorners(base, -w / 2 - pad, -h / 2 - pad, w + pad * 2, h + pad * 2), opacity, color: null })
        } else {
          const w = (img.width / img.height) * h
          sprites.push({ source: img, corners: rectCorners(base, -w / 2, -h / 2, w, h), opacity, color: colorAdjOf(fx) })
        }
      } else if (it.kind === 'text') {
        const pos = evalItemAnim(it, t)
        const fx = it.effects ?? []
        const f = Math.max(0.05, 1 + pos.z)
        let ax = W / 2 + (pos.x * W - W / 2) * f
        let ay = H / 2 + (pos.y * H - H / 2) * f
        const [shx, shy] = shakeOffset(fx, t, W, H)
        ax += shx; ay += shy
        const { m: cm, alpha: cAlpha } = this.controlsMatrix(controls, it, t, W, H)
        const base = matMul(cm, matMul(matT(ax, ay), matR(pos.rot)))
        const opacity = pos.opacity * cAlpha * fadeFactor(it, t)
        if (opacity <= 0) continue
        const size = Math.max(4, Math.round(it.fontSize * pos.scale * H * f))
        const dispText = it.typewriter ? [...it.text].slice(0, Math.floor([...it.text].length * Math.min(1, Math.max(0, (t - it.start) / Math.max(0.1, it.length * 0.85))))).join('') : it.text
        const key = `tx|${dispText}|${size}|${it.color}|${it.bold ? 1 : 0}|${it.font ?? ''}|${fxSig(fx)}|${W}`
        const cv = this.cached(key, () => {
          const mc = this.measureCtx()
          mc.font = `${it.bold ? 'bold ' : ''}${size}px ${fontFamilyOf(it.font)}`
          const lines = wrapText(mc, dispText, W * 0.92)
          const lineH = size * 1.25
          let textW = 0
          for (const ln of lines) textW = Math.max(textW, mc.measureText(ln).width)
          const shadowFx = fx.find((e) => e.type === 'shadow')
          const glowFx = fx.find((e) => e.type === 'glow')
          const shFx = shadowFx ?? glowFx
          const outlineFx = fx.find((e) => e.type === 'outline')
          const blurPx = Math.max(0, ...fx.filter((e) => e.type === 'blur').map((e) => (e.blur ?? 0.01) * H))
          const shBlur = shFx ? (shFx.blur ?? 0.02) * H : 0
          const shOff = shadowFx ? Math.max(Math.abs((shadowFx.x ?? 0.008) * W), Math.abs((shadowFx.y ?? 0.008) * H)) : 0
          const ow = outlineFx ? Math.max(1, (outlineFx.size ?? 0.006) * H) : 0
          const pad = Math.min(200, Math.ceil(Math.max(blurPx * 2.5, shBlur * 1.8 + shOff, ow * 2, size / 8)) + 4)
          const c = document.createElement('canvas')
          c.width = Math.max(2, Math.ceil(textW + pad * 2)); c.height = Math.max(2, Math.ceil(lines.length * lineH + pad * 2))
          const x = c.getContext('2d') as CanvasRenderingContext2D
          const filterStr = buildFxFilter(fx, H)
          if (filterStr) x.filter = filterStr
          if (shFx) {
            x.shadowColor = shFx.color ?? (shadowFx ? 'rgba(0,0,0,0.65)' : '#ffffff')
            x.shadowBlur = shBlur
            if (shadowFx) { x.shadowOffsetX = (shFx.x ?? 0.008) * W; x.shadowOffsetY = (shFx.y ?? 0.008) * H }
          }
          x.font = mc.font
          x.textAlign = 'center'; x.textBaseline = 'middle'
          const cx = c.width / 2, cy = c.height / 2
          lines.forEach((ln, i) => {
            const y = cy + (i - (lines.length - 1) / 2) * lineH
            if (outlineFx) { x.save(); x.lineWidth = size / 10 + ow * 2; x.strokeStyle = outlineFx.color ?? '#000000'; x.strokeText(ln, cx, y); x.restore() }
            x.lineWidth = size / 10; x.strokeStyle = 'rgba(0,0,0,0.8)'
            x.strokeText(ln, cx, y)
            x.fillStyle = it.color
            x.fillText(ln, cx, y)
          })
          return c
        })
        sprites.push({ source: cv, corners: rectCorners(base, -cv.width / 2, -cv.height / 2, cv.width, cv.height), opacity, color: null })
      }
    }

    // 字幕（最後の表示対象セリフ）
    const serifs = items.filter((i) => i.kind === 'serif' && i.showSubtitle)
    if (serifs.length > 0) {
      const it = serifs[serifs.length - 1]
      if (it.kind === 'serif') {
        const { m: cm, alpha: sAlpha } = this.controlsMatrix(controls, it, t, W, H)
        const size = Math.round(H * (it.subSize ?? 0.052))
        const key = `sub|${it.text}|${size}|${it.subColor ?? ''}|${it.subBold === false ? 0 : 1}|${it.subFont ?? ''}|${W}x${H}`
        const cv = this.cached(key, () => {
          const c = document.createElement('canvas')
          c.width = W; c.height = H
          const x = c.getContext('2d') as CanvasRenderingContext2D
          x.font = `${it.subBold === false ? '' : 'bold '}${size}px ${fontFamilyOf(it.subFont)}`
          x.textAlign = 'center'; x.textBaseline = 'alphabetic'
          const lines = wrapText(x, it.text, W * 0.9)
          x.lineWidth = size / 7; x.strokeStyle = 'rgba(0,0,0,0.9)'
          lines.forEach((ln, i) => {
            const y = H - H * 0.045 - (lines.length - 1 - i) * size * 1.3
            x.strokeText(ln, W / 2, y)
            x.fillStyle = it.subColor ?? '#fff'
            x.fillText(ln, W / 2, y)
          })
          return c
        })
        sprites.push({ source: cv, corners: rectCorners(cm, 0, 0, W, H), opacity: sAlpha, color: null })
      }
    }

    return { width: W, height: H, bg: '#101014', sprites }
  }
}
