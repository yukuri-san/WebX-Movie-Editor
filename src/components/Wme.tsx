import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { createStore, get as idbGet, set as idbSet } from 'idb-keyval'
import {
  YmmProject, YmmItem, YmmSerifItem, YmmCharaItem, YmmAudioItem, YmmTextItem, YmmKeyframe, YmmCharaDef, YmmCameraItem, YmmGroupItem, YmmEffect, YmmEffectType,
  createProject, projectDuration, activeItems, frameSize, ymmUid, mouthOpenAt, evalItemPos, evalItemAnim,
} from '../lib/ymm'
import { loadPsdDoc, renderPsdComposite, psdLayerCompositeBlank, type PsdDoc } from '../lib/psd'
import { loadFontRegistry, loadAllCustomFonts, addCustomFont, fontFamilyOf, type CustomFont } from '../lib/fonts'
import { notifyOs } from '../lib/notify'
import { GlRenderer } from '../lib/glRenderer'
import { GpuRenderer } from '../lib/gpuRenderer'
import { loadFfmpeg, resetFfmpeg, encodeWav } from '../lib/ffmpeg'
import { loadGifCtor, loadGifWorkerUrl } from '../lib/gif'

// WME-Animator（スタンドアロン版）— アニメーション／モーショングラフィックス特化の動画編集アプリ。
// 描画は drawWmeFrame に集約し、プレビューと書き出しで同じ関数を使う。
// この単独版は音声合成（AquesTalk）を搭載しない。セリフは字幕として扱う。

const LS_KEY = 'wme-sa-project'
const assetStore = createStore('wme-sa-assets', 'kv')

const KIND_LABEL: Record<YmmItem['kind'], string> = {
  serif: 'セリフ', chara: '立ち絵', image: '画像', text: 'テキスト', audio: '音声', camera: 'カメラ制御', group: 'グループ制御',
}
const KIND_ICON: Record<YmmItem['kind'], string> = {
  serif: '💬', chara: '🎭', image: '🖼', text: '🔤', audio: '🎵', camera: '🎥', group: '🗂',
}
const KIND_COLOR: Record<YmmItem['kind'], string> = {
  serif: '#7c5cd6', chara: '#2f9e6e', image: '#3e7cb1', text: '#c7742c', audio: '#8a6d3b', camera: '#b03a5b', group: '#5b7f3a',
}
const LAYERS = 6

type ImgLike = CanvasImageSource & { width: number; height: number }

function loadProject(): YmmProject {
  try {
    const raw = localStorage.getItem(LS_KEY)
    if (raw) {
      const p = JSON.parse(raw) as YmmProject
      if (p && p.settings && Array.isArray(p.items) && Array.isArray(p.charas)) return p
    }
  } catch { /* ignore */ }
  return createProject()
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

/** 1フレームを描く（プレビュー・書き出し共用）。images は assetKey → 画像/合成済みキャンバス */
const EFFECT_LABEL: Record<YmmEffectType, string> = {
  shadow: 'ドロップシャドウ', glow: 'グロー', outline: '縁取り', blur: 'ぼかし', color: '色調補正', invert: '色反転', shake: '振動',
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

function BezierEditor({ value, onChange }: { value: [number, number, number, number]; onChange: (v: [number, number, number, number]) => void }) {
  const ref = useRef<SVGSVGElement>(null)
  const dragRef = useRef<0 | 1 | null>(null)
  const S = 120
  const px = (x: number) => 10 + x * (S - 20)
  const py = (y: number) => S - 10 - ((y + 0.5) / 2) * (S - 20)
  const invY = (p: number) => ((S - 10 - p) / (S - 20)) * 2 - 0.5
  const p1: [number, number] = [px(value[0]), py(value[1])]
  const p2: [number, number] = [px(value[2]), py(value[3])]
  const move = (e: React.PointerEvent) => {
    if (dragRef.current === null || !ref.current) return
    const rect = ref.current.getBoundingClientRect()
    const lx = (e.clientX - rect.left) * (S / rect.width)
    const ly = (e.clientY - rect.top) * (S / rect.height)
    const x = Math.min(1, Math.max(0, Math.round(((lx - 10) / (S - 20)) * 100) / 100))
    const y = Math.min(1.5, Math.max(-0.5, Math.round(invY(ly) * 100) / 100))
    const next: [number, number, number, number] = [...value]
    if (dragRef.current === 0) { next[0] = x; next[1] = y } else { next[2] = x; next[3] = y }
    onChange(next)
  }
  return (
    <div className="wme-bez">
      <svg ref={ref} viewBox={`0 0 ${S} ${S}`} className="wme-bez-svg" onPointerMove={move} onPointerUp={() => { dragRef.current = null }} onPointerLeave={() => { dragRef.current = null }}>
        <line x1={px(0)} y1={py(0)} x2={px(1)} y2={py(0)} stroke="rgba(128,128,128,.4)" strokeWidth="0.5" />
        <line x1={px(0)} y1={py(1)} x2={px(1)} y2={py(1)} stroke="rgba(128,128,128,.4)" strokeWidth="0.5" />
        <line x1={px(0)} y1={py(0)} x2={p1[0]} y2={p1[1]} stroke="#c7742c" strokeWidth="1" />
        <line x1={px(1)} y1={py(1)} x2={p2[0]} y2={p2[1]} stroke="#3e7cb1" strokeWidth="1" />
        <path d={`M ${px(0)} ${py(0)} C ${p1[0]} ${p1[1]}, ${p2[0]} ${p2[1]}, ${px(1)} ${py(1)}`} fill="none" stroke="currentColor" strokeWidth="2" />
        <circle cx={px(0)} cy={py(0)} r="3" fill="currentColor" />
        <circle cx={px(1)} cy={py(1)} r="3" fill="currentColor" />
        <circle cx={p1[0]} cy={p1[1]} r="6" fill="#c7742c" style={{ cursor: 'grab' }} onPointerDown={(e) => { e.stopPropagation(); dragRef.current = 0 }} />
        <circle cx={p2[0]} cy={p2[1]} r="6" fill="#3e7cb1" style={{ cursor: 'grab' }} onPointerDown={(e) => { e.stopPropagation(); dragRef.current = 1 }} />
      </svg>
      <span className="hint">ベジェ ({value[0]}, {value[1]}) / ({value[2]}, {value[3]})</span>
    </div>
  )
}

function fadeVolumeAt(volume: number, length: number, fadeIn: number, fadeOut: number, rel: number): number {
  let v = volume
  if (fadeIn > 0) v *= Math.min(1, Math.max(0, rel / fadeIn))
  if (fadeOut > 0) v *= Math.min(1, Math.max(0, (length - rel) / fadeOut))
  return v
}

/** 音声パラメータへフェードのランプを設定する。t0Abs=鳴り始めの絶対時刻、rel0=アイテム内開始位置、len=アイテム長 */
function applyFadeRamps(param: AudioParam, volume: number, length: number, fadeIn: number, fadeOut: number, t0Abs: number, rel0: number) {
  if (fadeIn <= 0 && fadeOut <= 0) { param.value = volume; return }
  const volAt = (rel: number) => fadeVolumeAt(volume, length, fadeIn, fadeOut, rel)
  const pts: [number, number][] = [[t0Abs, volAt(rel0)]]
  if (fadeIn > 0 && rel0 < fadeIn) pts.push([t0Abs + (fadeIn - rel0), volAt(fadeIn)])
  if (fadeOut > 0) {
    const relF = length - fadeOut
    if (relF > rel0 && relF > fadeIn) pts.push([t0Abs + (relF - rel0), volAt(relF)])
    pts.push([t0Abs + (length - rel0), 0])
  }
  param.setValueAtTime(pts[0][1], Math.max(0, pts[0][0]))
  for (let i = 1; i < pts.length; i++) param.linearRampToValueAtTime(pts[i][1], Math.max(0, pts[i][0]))
}

function fadeFactor(it: { start: number; length: number; fadeIn?: number; fadeOut?: number }, t: number): number {
  let a = 1
  const rel = t - it.start
  if (it.fadeIn && it.fadeIn > 0) a = Math.min(a, Math.max(0, rel / it.fadeIn))
  if (it.fadeOut && it.fadeOut > 0) a = Math.min(a, Math.max(0, (it.length - rel) / it.fadeOut))
  return a
}

export function drawWmeFrame(
  ctx: CanvasRenderingContext2D,
  project: YmmProject,
  t: number,
  images: Map<string, ImgLike>,
) {
  const { width: W, height: H } = frameSize(project.settings)
  ctx.fillStyle = '#101014'
  ctx.fillRect(0, 0, W, H)
  const items = activeItems(project, t)
  const controls = items.filter((i) => i.kind === 'camera' || i.kind === 'group')
  // カメラ制御・グループ制御：自分のレイヤーより下（番号が大きい側）のアイテム全体へ変換をかける。戻り値は不透明度の倍率
  const applyControls = (target: YmmItem): number => {
    let alpha = 1
    for (const c of controls) {
      if (c.kind !== 'camera' && c.kind !== 'group') continue
      if (c.layer >= target.layer) continue
      const a = evalItemAnim(c, t)
      const zoom = Math.max(0.05, a.scale * (1 + a.z))
      ctx.translate(W / 2, H / 2)
      ctx.rotate((a.rot * Math.PI) / 180)
      ctx.scale(zoom, zoom)
      if (c.kind === 'camera') {
        ctx.translate(-a.x * W, -a.y * H)
      } else {
        ctx.translate(-W / 2 + (a.x - 0.5) * W, -H / 2 + (a.y - 0.5) * H)
        alpha *= a.opacity
      }
    }
    return alpha
  }
  for (const it of items) {
    if (it.kind === 'chara' || it.kind === 'image') {
      const img = images.get(it.assetKey)
      const pos = evalItemAnim(it, t)
      const fx = it.effects ?? []
      const f = Math.max(0.05, 1 + pos.z)
      let ax = W / 2 + (pos.x * W - W / 2) * f
      let ay = H / 2 + (pos.y * H - H / 2) * f
      const shakeFx = fx.find((e) => e.type === 'shake')
      if (shakeFx) { const n = Math.floor(t * 24); const h1 = Math.sin(n * 127.1) * 43758.5453; const h2 = Math.sin(n * 311.7) * 12543.123; ax += ((h1 - Math.floor(h1)) - 0.5) * 2 * (shakeFx.size ?? 0.01) * W; ay += ((h2 - Math.floor(h2)) - 0.5) * 2 * (shakeFx.size ?? 0.01) * H }
      const h = pos.scale * H * f
      ctx.save()
      const cAlpha = applyControls(it)
      ctx.globalAlpha = pos.opacity * cAlpha * fadeFactor(it, t)
      const filterStr = buildFxFilter(fx, H)
      if (filterStr) ctx.filter = filterStr
      const shadowFx = fx.find((e) => e.type === 'shadow')
      const glowFx = fx.find((e) => e.type === 'glow')
      const shFx = shadowFx ?? glowFx
      if (shFx) { ctx.shadowColor = shFx.color ?? (shadowFx ? 'rgba(0,0,0,0.65)' : '#ffffff'); ctx.shadowBlur = (shFx.blur ?? 0.02) * H; if (shadowFx) { ctx.shadowOffsetX = (shFx.x ?? 0.008) * W; ctx.shadowOffsetY = (shFx.y ?? 0.008) * H } }
      ctx.translate(ax, ay - h / 2)
      ctx.rotate((pos.rot * Math.PI) / 180)
      if (img) {
        const w = (img.width / img.height) * h
        const outlineFx = fx.find((e) => e.type === 'outline')
        if (outlineFx) {
          const ow = Math.max(1, (outlineFx.size ?? 0.006) * H)
          ctx.save()
          ctx.shadowColor = outlineFx.color ?? '#000000'
          ctx.shadowBlur = 0
          for (const [ox, oy] of [[ow, 0], [-ow, 0], [0, ow], [0, -ow]]) { ctx.shadowOffsetX = ox; ctx.shadowOffsetY = oy; ctx.drawImage(img, -w / 2, -h / 2, w, h) }
          ctx.restore()
        }
        ctx.drawImage(img, -w / 2, -h / 2, w, h)
      } else {
        const w = h * 0.62
        ctx.fillStyle = 'rgba(255,255,255,0.08)'
        ctx.strokeStyle = 'rgba(255,255,255,0.35)'
        ctx.beginPath()
        ctx.roundRect(-w / 2, -h / 2, w, h, 12)
        ctx.fill(); ctx.stroke()
        ctx.fillStyle = 'rgba(255,255,255,0.6)'
        ctx.font = `bold ${Math.round(H * 0.03)}px sans-serif`
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
        const label = it.kind === 'chara' ? (project.charas.find((c) => c.id === it.charId)?.name ?? '立ち絵') : '画像'
        ctx.fillText(`🖼 ${label}`, 0, 0)
      }
      ctx.restore()
    } else if (it.kind === 'text') {
      const pos = evalItemAnim(it, t)
      const fx = it.effects ?? []
      const f = Math.max(0.05, 1 + pos.z)
      let ax = W / 2 + (pos.x * W - W / 2) * f
      let ay = H / 2 + (pos.y * H - H / 2) * f
      const shakeFx = fx.find((e) => e.type === 'shake')
      if (shakeFx) { const n = Math.floor(t * 24); const h1 = Math.sin(n * 127.1) * 43758.5453; const h2 = Math.sin(n * 311.7) * 12543.123; ax += ((h1 - Math.floor(h1)) - 0.5) * 2 * (shakeFx.size ?? 0.01) * W; ay += ((h2 - Math.floor(h2)) - 0.5) * 2 * (shakeFx.size ?? 0.01) * H }
      ctx.save()
      const cAlpha = applyControls(it)
      ctx.globalAlpha = pos.opacity * cAlpha * fadeFactor(it, t)
      const filterStr = buildFxFilter(fx, H)
      if (filterStr) ctx.filter = filterStr
      const shadowFx = fx.find((e) => e.type === 'shadow')
      const glowFx = fx.find((e) => e.type === 'glow')
      const shFx = shadowFx ?? glowFx
      if (shFx) { ctx.shadowColor = shFx.color ?? (shadowFx ? 'rgba(0,0,0,0.65)' : '#ffffff'); ctx.shadowBlur = (shFx.blur ?? 0.02) * H; if (shadowFx) { ctx.shadowOffsetX = (shFx.x ?? 0.008) * W; ctx.shadowOffsetY = (shFx.y ?? 0.008) * H } }
      ctx.translate(ax, ay)
      ctx.rotate((pos.rot * Math.PI) / 180)
      const size = it.fontSize * pos.scale * H * f
      ctx.font = `${it.bold ? 'bold ' : ''}${size}px ${fontFamilyOf(it.font)}`
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
      ctx.lineWidth = size / 10; ctx.strokeStyle = 'rgba(0,0,0,0.8)'
      const dispText = it.typewriter ? [...it.text].slice(0, Math.floor([...it.text].length * Math.min(1, Math.max(0, (t - it.start) / Math.max(0.1, it.length * 0.85))))).join('') : it.text
      const lines = wrapText(ctx, dispText, W * 0.92)
      const outlineFx = fx.find((e) => e.type === 'outline')
      lines.forEach((ln, i) => {
        const y = (i - (lines.length - 1) / 2) * size * 1.25
        if (outlineFx) { ctx.save(); ctx.lineWidth = size / 10 + Math.max(1, (outlineFx.size ?? 0.006) * H) * 2; ctx.strokeStyle = outlineFx.color ?? '#000000'; ctx.strokeText(ln, 0, y); ctx.restore() }
        ctx.strokeText(ln, 0, y)
        ctx.fillStyle = it.color
        ctx.fillText(ln, 0, y)
      })
      ctx.restore()
    }
  }
  const serif = items.filter((i): i is YmmSerifItem => i.kind === 'serif' && i.showSubtitle)
  if (serif.length > 0) {
    const it = serif[serif.length - 1]
    ctx.save()
    const sAlpha = applyControls(it)
    if (sAlpha !== 1) ctx.globalAlpha = sAlpha
    const size = H * (it.subSize ?? 0.052)
    ctx.font = `${it.subBold === false ? '' : 'bold '}${size}px ${fontFamilyOf(it.subFont)}`
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic'
    const lines = wrapText(ctx, it.text, W * 0.9)
    ctx.lineWidth = size / 7; ctx.strokeStyle = 'rgba(0,0,0,0.9)'
    lines.forEach((ln, i) => {
      const y = H - H * 0.045 - (lines.length - 1 - i) * size * 1.3
      ctx.strokeText(ln, W / 2, y)
      ctx.fillStyle = it.subColor ?? '#fff'
      ctx.fillText(ln, W / 2, y)
    })
    ctx.restore()
  }
}

/** 書き出したMP4の音声トラックのサンプル数を数える（無音ファイルの検出用）。音声トラックが無ければ -1 */
function mp4AudioSampleCount(buf: ArrayBuffer): number {
  const dv = new DataView(buf)
  const typeAt = (o: number) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3))
  let audioSamples = -1
  const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl'])
  const walk = (start: number, end: number, inSoundTrak: boolean) => {
    let o = start
    let sound = inSoundTrak
    while (o + 8 <= end) {
      const size = dv.getUint32(o)
      if (size < 8) break
      const t = typeAt(o + 4)
      const contentStart = o + 8
      const boxEnd = o + size
      if (t === 'hdlr') sound = typeAt(contentStart + 8) === 'soun'
      if (t === 'stsz' && sound) audioSamples = dv.getUint32(contentStart + 4)
      if (CONTAINERS.has(t)) walk(contentStart, boxEnd, t === 'trak' ? false : sound)
      o += size
    }
  }
  walk(0, buf.byteLength, false)
  return audioSamples
}

/**
 * 数値入力：入力中はクランプせず、フォーカスが外れたときに範囲へ収める。
 * （入力のたびにクランプすると「120」と打てず「200」になる等の事故が起きるため）
 */

// ---------- 音声アイテムの波形（タイムライン表示用） ----------
const waveCache = new Map<string, Float32Array>()
async function computePeaks(key: string): Promise<Float32Array | null> {
  const hit = waveCache.get(key)
  if (hit) return hit
  try {
    const data = await idbGet(key, assetStore) as ArrayBuffer | undefined
    if (!data) return null
    const off = new OfflineAudioContext(1, 1, 44100)
    const buf = await off.decodeAudioData(data.slice(0))
    const ch = buf.getChannelData(0)
    const N = 240
    const peaks = new Float32Array(N)
    const step = Math.max(1, Math.floor(ch.length / N))
    for (let i = 0; i < N; i++) {
      let m = 0
      const s = i * step
      for (let j = 0; j < step; j += 16) { const v = Math.abs(ch[s + j] ?? 0); if (v > m) m = v }
      peaks[i] = m
    }
    waveCache.set(key, peaks)
    return peaks
  } catch { return null }
}
function WavePeaks({ assetKey }: { assetKey: string }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    let dead = false
    void computePeaks(assetKey).then((peaks) => {
      const cv = ref.current
      if (dead || !cv || !peaks) return
      const w = cv.clientWidth || 120, h = cv.clientHeight || 30
      if (cv.width !== w * 2) { cv.width = w * 2; cv.height = h * 2 }
      const ctx = cv.getContext('2d')
      if (!ctx) return
      ctx.clearRect(0, 0, cv.width, cv.height)
      ctx.fillStyle = 'rgba(255,255,255,.75)'
      const n = peaks.length, bw = cv.width / n
      for (let i = 0; i < n; i++) {
        const bh = Math.max(2, peaks[i] * cv.height * 0.92)
        ctx.fillRect(i * bw + 0.5, (cv.height - bh) / 2, Math.max(1, bw - 1), bh)
      }
    })
    return () => { dead = true }
  }, [assetKey])
  return <canvas ref={ref} className="wme-wave" aria-hidden="true" />
}

function NumField({ value, min, max, step, onCommit }: {
  value: number
  min?: number
  max?: number
  step?: number
  onCommit: (n: number) => void
}) {
  const [text, setText] = useState<string | null>(null)
  return (
    <input
      className="text-input wme-num"
      type="number"
      min={min}
      max={max}
      step={step}
      value={text ?? String(value)}
      onChange={(e) => {
        setText(e.target.value)
        const n = Number(e.target.value)
        if (e.target.value !== '' && Number.isFinite(n)) onCommit(n)
      }}
      onBlur={() => {
        if (text !== null) {
          const n = Number(text)
          if (Number.isFinite(n)) {
            const c = Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n))
            if (c !== n) onCommit(c)
          }
          setText(null)
        }
      }}
    />
  )
}

function textOnColor(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex)
  if (!m) return '#ffffff'
  const n = parseInt(m[1], 16)
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? '#1a1a1a' : '#ffffff'
}

function buildSampleProject(): YmmProject {
  const p = createProject()
  p.name = 'サンプル：タイトルアニメーション'
  const ch = p.charas[0]
  const title: YmmTextItem = {
    id: ymmUid(), start: 0, layer: 3, kind: 'text', length: 6,
    text: 'WME-Animator', x: 0.5, y: 0.42, fontSize: 0.11, color: '#ffffff', bold: true,
    keyframes: [
      { t: 0, x: 0.5, y: 0.42, scale: 0.5, opacity: 0, easing: 'bezier', bezier: [0.16, 1, 0.3, 1] },
      { t: 0.9, x: 0.5, y: 0.42, scale: 1.08, opacity: 1, easing: 'smooth' },
      { t: 1.2, x: 0.5, y: 0.42, scale: 1, opacity: 1, easing: 'smooth' },
    ],
    effects: [{ id: ymmUid(), type: 'glow', color: '#7aa2ff', blur: 0.035 }],
    fadeOut: 0.5,
  }
  const sub: YmmTextItem = {
    id: ymmUid(), start: 1, layer: 3, kind: 'text', length: 5,
    text: 'ベジェ曲線 × 中間点 × 映像エフェクト', x: 0.5, y: 0.62, fontSize: 0.05, color: '#ffd76a', bold: true,
    typewriter: true, fadeOut: 0.5,
  }
  const serif: YmmSerifItem = {
    id: ymmUid(), start: 1.5, layer: 1, kind: 'serif', length: 3.5,
    charId: ch?.id ?? '', text: 'サンプルです。タイムラインの◆をドラッグするとキーの位置を変えられます', koeEdit: null,
    voiceId: ch?.voiceId ?? 'f1', speed: 100, pitch: 100, intonation: 100, audioKey: null, showSubtitle: true,
  }
  const cam: YmmCameraItem = {
    id: ymmUid(), start: 0, layer: 0, kind: 'camera', length: 6, x: 0.5, y: 0.5, scale: 1,
    keyframes: [
      { t: 0, x: 0.5, y: 0.5, scale: 1, easing: 'smooth' },
      { t: 3, x: 0.46, y: 0.47, scale: 1.3, easing: 'smooth' },
      { t: 6, x: 0.5, y: 0.5, scale: 1, easing: 'smooth' },
    ],
  }
  const fin: YmmTextItem = {
    id: ymmUid(), start: 5.2, layer: 4, kind: 'text', length: 1.6,
    text: 'FIN', x: 0.5, y: 0.5, fontSize: 0.09, color: '#ffffff', bold: true, fadeIn: 0.4,
  }
  p.items = [cam, serif, title, sub, fin]
  p.updatedAt = Date.now()
  return p
}

export default function Wme() {
  const [project, setProject] = useState<YmmProject>(loadProject)
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [pxPerSec, setPxPerSec] = useState(64)
  const [helpOpen, setHelpOpen] = useState(false)
  const [snap, setSnap] = useState(true)
  const [sideOpen, setSideOpen] = useState(false)
  const clipboardRef = useRef<YmmItem | null>(null)
  const [statusMsg, setStatusMsg] = useState('')
  const [assetTick, setAssetTick] = useState(0)
  const [exporting, setExporting] = useState<number | null>(null) // 0..1 進捗 / null は未実行
  const [psdModalOpen, setPsdModalOpen] = useState(false) // PSD設定の別ウィンドウ表示
  const [importOpen, setImportOpen] = useState(false)
  const csvInputRef = useRef<HTMLInputElement>(null)
  const [charaModalOpen, setCharaModalOpen] = useState(false)
  const [charaEditId, setCharaEditId] = useState<string>('')
  const [itemCtx, setItemCtx] = useState<{ x: number; y: number; id: string } | null>(null)
  const serifTextRef = useRef<HTMLTextAreaElement>(null)
  // プレビューの別ウィンドウ化（ポップアウト）
  const [popContainer, setPopContainer] = useState<HTMLElement | null>(null)
  const popWinRef = useRef<Window | null>(null)
  const openPreviewWindow = useCallback(() => {
    if (popWinRef.current && !popWinRef.current.closed) { popWinRef.current.focus(); return }
    const win = window.open('', 'wme-preview', 'width=920,height=620')
    if (!win) { setStatusMsg('ポップアップがブロックされました。ブラウザのポップアップ許可を確認してください'); return }
    popWinRef.current = win
    win.document.title = 'WME プレビュー'
    document.querySelectorAll('style, link[rel="stylesheet"]').forEach((n) => { win.document.head.appendChild(n.cloneNode(true)) })
    const container = win.document.createElement('div')
    container.className = 'wme-pop-root'
    win.document.body.appendChild(container)
    win.document.body.style.margin = '0'
    win.addEventListener('beforeunload', () => { popWinRef.current = null; setPopContainer(null) })
    setPopContainer(container)
  }, [])
  const closePreviewWindow = useCallback(() => {
    popWinRef.current?.close()
    popWinRef.current = null
    setPopContainer(null)
  }, [])
  useEffect(() => {
    if (!popContainer) return
    const iv = window.setInterval(() => { if (popWinRef.current?.closed) { popWinRef.current = null; setPopContainer(null) } }, 600)
    return () => window.clearInterval(iv)
  }, [popContainer])

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const rafRef = useRef(0)
  const lastRef = useRef(0)
  const imagesRef = useRef(new Map<string, ImgLike>())
  const psdRef = useRef(new Map<string, PsdDoc>())
  const compositeRef = useRef(new Map<string, HTMLCanvasElement>())
  // PSD合成結果を PNG 化した画像（表示はキャンバス直渡しでなく画像として行う）
  const psdImgRef = useRef(new Map<string, HTMLImageElement>())
  const psdImgPendingRef = useRef(new Set<string>())
  // ファイル選択は label(htmlFor) → input のネイティブ起動がモバイルで最も確実。
  // accept で種類を制限すると iOS のピッカーで PSD 等が選べなくなるため、制限はせず
  // 選択後に拡張子・タイプで判定する。
  type PendingFile = { mode: 'replace'; itemId: string } | { mode: 'add'; kind: 'chara' | 'image' | 'audio' }
  const pendingRef = useRef<PendingFile | null>(null)
  const actxRef = useRef<AudioContext | null>(null)
  const buffersRef = useRef(new Map<string, AudioBuffer>())
  const sourcesRef = useRef<AudioBufferSourceNode[]>([])
  const exportCancelRef = useRef(false)
  // 描画エンジン（従来版/WebGL/WebGPU試験的）と出力エンジン（従来版/FFmpeg）。端末ごとの設定として保存する
  type RenderEngine = 'legacy' | 'webgl' | 'webgpu'
  type ExportEngine = 'webcodecs' | 'ffmpeg'
  const loadEnginePref = (): { render: RenderEngine; export: ExportEngine } => {
    try {
      const j = JSON.parse(localStorage.getItem('wme-sa-engines') || '{}') as { render?: string; export?: string }
      return {
        render: j.render === 'webgl' || j.render === 'webgpu' ? j.render : 'legacy',
        export: j.export === 'ffmpeg' ? 'ffmpeg' : 'webcodecs',
      }
    } catch { return { render: 'legacy', export: 'webcodecs' } }
  }
  const [enginePref] = useState(loadEnginePref)
  const [renderEngine, setRenderEngineState] = useState<RenderEngine>(enginePref.render)
  const [exportEngine, setExportEngineState] = useState<ExportEngine>(enginePref.export)
  const saveEnginePref = (render: RenderEngine, exp: ExportEngine) => {
    try { localStorage.setItem('wme-sa-engines', JSON.stringify({ render, export: exp })) } catch { /* ignore */ }
  }
  const setRenderEngine = (e: RenderEngine) => { setRenderEngineState(e); saveEnginePref(e, exportEngine) }
  const setExportEngine = (e: ExportEngine) => { setExportEngineState(e); saveEnginePref(renderEngine, e) }
  const [gpuTick, setGpuTick] = useState(0)
  const glRendererRef = useRef<GlRenderer | null>(null)
  const gpuRendererRef = useRef<GpuRenderer | null>(null)
  /** 指定エンジンで cv に1フレーム描く（GPU系は事前に attach 済みであること）。失敗したら false */
  const drawWithEngine = (cv: HTMLCanvasElement, proj: YmmProject, t: number, engine: RenderEngine): boolean => {
    const images = frameImages(proj, t)
    if (engine === 'webgl') {
      if (!glRendererRef.current) glRendererRef.current = new GlRenderer()
      if (!glRendererRef.current.attach(cv)) return false
      return glRendererRef.current.draw(proj, t, images)
    }
    if (engine === 'webgpu') {
      if (!gpuRendererRef.current) return false
      return gpuRendererRef.current.draw(proj, t, images)
    }
    const ctx = cv.getContext('2d')
    if (!ctx) return false
    drawWmeFrame(ctx, proj, t, images)
    return true
  }
  /** 書き出し用キャンバスを用意し、選択中エンジンで描ける状態にする。使えない場合は従来版に落とす */
  const prepEngineCanvas = async (w: number, h: number): Promise<{ cv: HTMLCanvasElement; engine: RenderEngine }> => {
    const mk = () => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c }
    if (renderEngine === 'webgl') {
      const cv = mk()
      if (!glRendererRef.current) glRendererRef.current = new GlRenderer()
      if (glRendererRef.current.attach(cv)) return { cv, engine: 'webgl' }
      return { cv: mk(), engine: 'legacy' }
    }
    if (renderEngine === 'webgpu') {
      const cv = mk()
      if (!gpuRendererRef.current) gpuRendererRef.current = new GpuRenderer()
      if (await gpuRendererRef.current.attach(cv)) return { cv, engine: 'webgpu' }
      return { cv: mk(), engine: 'legacy' }
    }
    return { cv: mk(), engine: 'legacy' }
  }
  const projectRef = useRef(project)
  projectRef.current = project

  const duration = projectDuration(project)
  const { width: FW, height: FH } = frameSize(project.settings)
  const selected = project.items.find((i) => i.id === selectedId) ?? null
  const selectedCharaDef = selected && (selected.kind === 'serif' || selected.kind === 'chara')
    ? project.charas.find((c) => c.id === selected.charId) : undefined
  const selectedPsd: PsdDoc | undefined = selected?.kind === 'chara' && selected.isPsd
    ? psdRef.current.get(selected.psdKey ?? selected.assetKey) : undefined

  // PSD診断：合成結果に不透明ピクセルがどれだけあるか（表示不具合の切り分け用）
  const psdDiag = useMemo(() => {
    if (!selectedPsd || !selected || selected.kind !== 'chara') return null
    const visible = new Set(selected.baseLayers ?? selectedPsd.layers.filter((l) => l.visible).map((l) => l.name))
    const cv = renderPsdComposite(selectedPsd, visible)
    let opaque = 0
    let total = 0
    const ctx = cv.width > 0 && cv.height > 0 ? cv.getContext('2d') : null
    if (ctx) {
      const d = ctx.getImageData(0, 0, cv.width, cv.height).data
      for (let i = 3; i < d.length; i += 64) { total++; if (d[i] > 10) opaque++ }
    }
    return {
      docW: selectedPsd.width, docH: selectedPsd.height,
      cvW: cv.width, cvH: cv.height,
      pct: total ? Math.round((opaque / total) * 100) : 0,
      withCanvas: selectedPsd.layers.filter((l) => l.canvas).length,
      layers: selectedPsd.layers.length,
      fallback: psdLayerCompositeBlank(selectedPsd, visible),
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPsd, selected, assetTick])

  // PSDレイヤーのサムネイル（レイヤーごとの画像サンプル表示用）
  const psdThumbs = useMemo(() => {
    const m = new Map<string, string>()
    if (!selectedPsd) return m
    for (const l of selectedPsd.layers) {
      if (!l.canvas || l.canvas.width === 0 || l.canvas.height === 0) continue
      try {
        const t = document.createElement('canvas')
        const S = 44
        t.width = S; t.height = S
        const tctx = t.getContext('2d')
        if (!tctx) continue
        const scale = Math.min(S / l.canvas.width, S / l.canvas.height)
        const w = Math.max(1, Math.round(l.canvas.width * scale))
        const h = Math.max(1, Math.round(l.canvas.height * scale))
        tctx.drawImage(l.canvas, (S - w) / 2, (S - h) / 2, w, h)
        m.set(l.name, t.toDataURL('image/png'))
      } catch { /* ignore */ }
    }
    return m
  }, [selectedPsd])

  useEffect(() => {
    try { localStorage.setItem(LS_KEY, JSON.stringify(project)) } catch { /* ignore */ }
  }, [project])

  // カスタムフォント（TTF/OTF）
  const [fonts, setFonts] = useState<CustomFont[]>(loadFontRegistry)
  useEffect(() => { void loadAllCustomFonts().then(() => setAssetTick((v) => v + 1)) }, [])
  const onFontFile = async (file: File) => {
    if (!/\.(ttf|otf|woff2?)$/i.test(file.name)) { setStatusMsg('TTF / OTF / WOFF のフォントファイルを選んでください'); return }
    const f = await addCustomFont(file)
    if (f) {
      setFonts(loadFontRegistry())
      setAssetTick((v) => v + 1)
      setStatusMsg(`フォント「${f.name}」を追加しました`)
    } else {
      setStatusMsg('フォントの読み込みに失敗しました')
    }
  }
  const fontOptions = (
    <>
      <option value="">ゴシック（標準）</option>
      <option value="serif">明朝</option>
      {fonts.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
    </>
  )

  // ---------- 素材読み込み ----------
  const ensureImage = useCallback(async (key: string) => {
    if (!key || imagesRef.current.has(key)) return
    try {
      const data = await idbGet(key, assetStore) as ArrayBuffer | undefined
      if (!data) return
      const url = URL.createObjectURL(new Blob([data]))
      const img = new Image()
      await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error('img')); img.src = url })
      imagesRef.current.set(key, img as unknown as ImgLike)
      setAssetTick((v) => v + 1)
    } catch { /* ignore */ }
  }, [])

  const ensurePsd = useCallback(async (key: string) => {
    if (!key || psdRef.current.has(key)) return
    try {
      const data = await idbGet(key, assetStore) as ArrayBuffer | undefined
      if (!data) return
      psdRef.current.set(key, loadPsdDoc(data))
      setAssetTick((v) => v + 1)
    } catch { /* ignore */ }
  }, [])

  useEffect(() => {
    for (const it of project.items) {
      if (it.kind === 'chara') {
        if (it.isPsd) {
          void ensurePsd(it.psdKey ?? it.assetKey)
          // 旧データ移行：PSDキーが未保存なら現在の assetKey を PSD 本体として記録
          if (!it.psdKey && it.assetKey && !(it.variants ?? []).some((v) => v.assetKey === it.assetKey)) {
            patchItem(it.id, { psdKey: it.assetKey })
          }
        } else void ensureImage(it.assetKey)
        for (const v of it.variants ?? []) void ensureImage(v.assetKey)
      }
      else if (it.kind === 'image') void ensureImage(it.assetKey)
    }
  }, [project.items, ensureImage, ensurePsd])

  // アイテムを選び直したら PSD 設定ウィンドウは閉じる
  useEffect(() => { setPsdModalOpen(false) }, [selectedId])
  useEffect(() => { setExprEdit(Object.keys(selectedCharaDef?.expressions ?? {})[0] ?? '通常') }, [selectedCharaDef?.id])

  // 立ち絵への複数画像追加（差分切り替え用）
  const variantTargetRef = useRef<string | null>(null)
  const onVariantFiles = async (files: FileList) => {
    const itemId = variantTargetRef.current
    variantTargetRef.current = null
    if (!itemId) return
    const added: { name: string; assetKey: string }[] = []
    for (const file of Array.from(files)) {
      if (!/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name) && !file.type.startsWith('image/')) continue
      const buf = await file.arrayBuffer()
      const key = `asset_${ymmUid()}`
      await idbSet(key, buf, assetStore)
      await ensureImage(key)
      added.push({ name: file.name.replace(/\.[^.]+$/, ''), assetKey: key })
    }
    if (added.length === 0) { setStatusMsg('画像ファイルを選んでください'); return }
    setProject((p) => ({
      ...p, updatedAt: Date.now(),
      items: p.items.map((it) => {
        if (it.id !== itemId || it.kind !== 'chara') return it
        const existing = it.variants ?? []
        const names = new Set(existing.map((v) => v.name))
        const fresh = added.map((v) => {
          let name = v.name
          let n = 2
          while (names.has(name)) { name = `${v.name} (${n})`; n++ }
          names.add(name)
          return { ...v, name }
        })
        const variants = [...existing, ...fresh]
        const current = variants.find((v) => v.name === it.variant) ?? fresh[0]
        return { ...it, variants, variant: current.name, assetKey: current.assetKey }
      }),
    }))
    setStatusMsg(`画像を${added.length}枚追加しました`)
  }

  /** その時刻のフレーム用画像マップ（PSDは表情＋口パクで合成して差し込む） */
  const frameImages = useCallback((proj: YmmProject, t: number): Map<string, ImgLike> => {
    const map = new Map(imagesRef.current)
    for (const it of proj.items) {
      if (it.kind !== 'chara' || !it.isPsd || !it.assetKey) continue
      const doc = psdRef.current.get(it.assetKey)
      if (!doc) continue
      const def = proj.charas.find((c) => c.id === it.charId)
      const mouthOpen = def?.mouthOpen ?? []
      const mouthClosed = def?.mouthClosed ?? []
      const exprLayers = def?.expressions?.[it.expression] ?? []
      // 口パク（別設定）：割り当てがある場合のみ、セリフ中だけ口を差し替える
      let mouth: 'open' | 'closed' | null = null
      if (it.lipSync && (mouthOpen.length > 0 || mouthClosed.length > 0)) {
        const serif = proj.items.find((s) => s.kind === 'serif' && s.charId === it.charId && t >= s.start && t < s.start + s.length) as YmmSerifItem | undefined
        if (serif) mouth = mouthOpenAt(serif.start, t) ? 'open' : 'closed'
      }
      const baseSig = it.baseLayers ? it.baseLayers.join(',') : 'file'
      // 割り当て内容（表情・口パクのレイヤー構成）もキーに含める：割り当てを変えたら必ず再合成される
      const defSig = def ? JSON.stringify([def.expressions ?? {}, def.mouthOpen ?? [], def.mouthClosed ?? []]) : ''
      const cacheKey = `${it.assetKey}|${it.expression}|${mouth ?? 'base'}|${baseSig}|${defSig}`
      let cv = compositeRef.current.get(cacheKey)
      if (!cv) {
        // 基準は、アイテムに保存された初期表示レイヤー選択があればそれ、
        // なければ PSD ファイル自体の初期表示（表示フラグ）
        const visible = new Set<string>()
        if (it.baseLayers) {
          for (const n of it.baseLayers) visible.add(n)
        } else {
          for (const l of doc.layers) if (l.visible) visible.add(l.name)
        }
        // 表情プリセットは初期表示への追加表示
        for (const n of exprLayers) visible.add(n)
        // 口パク：割り当て済みの口レイヤーを隠してから、開/閉のどちらかだけ出す
        if (mouth) {
          for (const n of [...mouthOpen, ...mouthClosed]) visible.delete(n)
          for (const n of (mouth === 'open' ? mouthOpen : mouthClosed)) visible.add(n)
        }
        cv = renderPsdComposite(doc, visible)
        compositeRef.current.set(cacheKey, cv)
      }
      // 表示は合成キャンバスをそのまま渡さず、PNG に変換した画像で行う。
      // ブラウザは PSD 由来のキャンバスを環境によって描けないことがあるため、
      // いったん画像（PNG）として確定させてから描く。変換が終わるまではキャンバスで代用。
      const pngImg = psdImgRef.current.get(cacheKey)
      if (pngImg) {
        map.set(it.assetKey, pngImg as unknown as ImgLike)
      } else {
        map.set(it.assetKey, cv)
        if (!psdImgPendingRef.current.has(cacheKey)) {
          psdImgPendingRef.current.add(cacheKey)
          const srcCv = cv
          srcCv.toBlob((b) => {
            if (!b) { psdImgPendingRef.current.delete(cacheKey); return }
            const url = URL.createObjectURL(b)
            const im = new Image()
            im.onload = () => { psdImgRef.current.set(cacheKey, im); setAssetTick((v) => v + 1) }
            im.onerror = () => { psdImgPendingRef.current.delete(cacheKey); URL.revokeObjectURL(url) }
            im.src = url
          }, 'image/png')
        }
      }
    }
    return map
  }, [])

  // プレビュー描画（描画エンジンに応じて振り分け。GPU系が使えない環境では従来版へ自動で落とす）
  useEffect(() => {
    const cv = canvasRef.current
    if (!cv) return
    if (renderEngine === 'webgpu') {
      if (!gpuRendererRef.current) gpuRendererRef.current = new GpuRenderer()
      const g = gpuRendererRef.current
      if (!g.isAttachedTo(cv)) {
        void g.attach(cv).then((ok) => {
          if (ok) setGpuTick((v) => v + 1)
          else { setRenderEngine('legacy'); setStatusMsg('WebGPUが使えないため、描画を従来版に切り替えました（試験的機能）') }
        })
        return
      }
      g.draw(project, time, frameImages(project, time))
      return
    }
    if (renderEngine === 'webgl') {
      if (!glRendererRef.current) glRendererRef.current = new GlRenderer()
      if (!glRendererRef.current.attach(cv)) {
        setRenderEngine('legacy')
        setStatusMsg('WebGLが使えないため、描画を従来版に切り替えました')
        return
      }
      glRendererRef.current.draw(project, time, frameImages(project, time))
      return
    }
    const ctx = cv.getContext('2d')
    if (!ctx) return
    drawWmeFrame(ctx, project, time, frameImages(project, time))
  }, [project, time, frameImages, assetTick, popContainer, renderEngine, gpuTick])

  // ---------- 音声プレビュー ----------
  const ensureBuffer = useCallback(async (key: string): Promise<AudioBuffer | null> => {
    const cached = buffersRef.current.get(key)
    if (cached) return cached
    try {
      const data = await idbGet(key, assetStore) as ArrayBuffer | undefined
      if (!data) return null
      if (!actxRef.current) actxRef.current = new AudioContext()
      const buf = await actxRef.current.decodeAudioData(data.slice(0))
      buffersRef.current.set(key, buf)
      return buf
    } catch { return null }
  }, [])

  const stopAudio = useCallback(() => {
    for (const s of sourcesRef.current) { try { s.stop() } catch { /* ignore */ } }
    sourcesRef.current = []
  }, [])

  const startAudio = useCallback(async (fromTime: number, proj: YmmProject) => {
    stopAudio()
    if (!actxRef.current) actxRef.current = new AudioContext()
    const ctx = actxRef.current
    if (ctx.state === 'suspended') await ctx.resume()
    const now = ctx.currentTime
    const schedule = async (key: string, start: number, length: number, volume: number, loop: boolean, mediaOffset = 0, fadeIn = 0, fadeOut = 0) => {
      if (start + length <= fromTime) return
      const buf = await ensureBuffer(key)
      if (!buf) return
      const src = ctx.createBufferSource()
      src.buffer = buf
      const gain = ctx.createGain()
      src.connect(gain); gain.connect(ctx.destination)
      const offset = Math.max(0, fromTime - start) + mediaOffset
      const delay = Math.max(0, start - fromTime)
      if (loop) gain.gain.value = volume
      else applyFadeRamps(gain.gain, volume, length, fadeIn, fadeOut, now + delay, Math.max(0, fromTime - start))
      try {
        if (loop) {
          src.loop = true
          src.start(now + delay, offset % buf.duration, length - Math.max(0, fromTime - start))
        } else {
          if (offset >= buf.duration) return
          src.start(now + delay, offset)
        }
      } catch { /* ignore */ }
      sourcesRef.current.push(src)
    }
    for (const it of proj.items) {
      if ((proj.hiddenLayers ?? []).includes(it.layer)) continue
      if (it.kind === 'serif' && it.audioKey) void schedule(it.audioKey, it.start, it.length, 1, false, it.audioOffset ?? 0)
      else if (it.kind === 'audio' && it.assetKey) void schedule(it.assetKey, it.start, it.length, it.volume, it.loop, it.offset ?? 0, it.fadeIn ?? 0, it.fadeOut ?? 0)
    }
  }, [ensureBuffer, stopAudio])

  // 再生ループ
  useEffect(() => {
    if (!playing) { stopAudio(); return }
    void startAudio(time, project)
    lastRef.current = performance.now()
    const step = (now: number) => {
      const dt = (now - lastRef.current) / 1000
      lastRef.current = now
      setTime((prev) => {
        const next = prev + dt
        if (next >= duration) { setPlaying(false); return duration }
        return next
      })
      rafRef.current = requestAnimationFrame(step)
    }
    rafRef.current = requestAnimationFrame(step)
    return () => { cancelAnimationFrame(rafRef.current); stopAudio() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, duration])

  // ---------- 編集操作 ----------
  const patchProject = (patch: Partial<YmmProject>) =>
    setProject((p) => ({ ...p, ...patch, updatedAt: Date.now() }))
  /** PSDの合成キャッシュを全部捨てて、表示を作り直す */
  const clearPsdCaches = useCallback(() => {
    compositeRef.current.clear()
    psdImgRef.current.clear()
    psdImgPendingRef.current.clear()
  }, [])
  const patchItem = useCallback((id: string, patch: Partial<YmmItem>) => {
    // 表示レイヤーの変更は合成を作り直す（古い合成が残って「変わらない」事故を防ぐ）
    if ('baseLayers' in patch || 'expression' in patch || 'variant' in patch || 'assetKey' in patch) clearPsdCaches()
    setProject((p) => ({ ...p, items: p.items.map((i) => (i.id === id ? ({ ...i, ...patch } as YmmItem) : i)), updatedAt: Date.now() }))
  }, [clearPsdCaches])
  const patchCharaDef = useCallback((id: string, patch: Partial<YmmProject['charas'][number]>) => {
    setProject((p) => ({ ...p, charas: p.charas.map((c) => (c.id === id ? { ...c, ...patch } : c)), updatedAt: Date.now() }))
    clearPsdCaches()
  }, [clearPsdCaches])
  const deleteItem = (id: string) => {
    setProject((p) => ({ ...p, items: p.items.filter((i) => i.id !== id) }))
    if (selectedId === id) setSelectedId(null)
  }

  /** 選択中アイテムを現在の再生位置で2つに分割する */
  const duplicateItem = (it: YmmItem) => {
    const copy = { ...it, id: ymmUid(), start: Math.round((it.start + it.length + 0.1) * 10) / 10 }
    setProject((p) => ({ ...p, items: [...p.items, copy] }))
    setSelectedId(copy.id)
    setStatusMsg('アイテムを複製しました')
  }
  const toggleLayerHidden = (layer: number) => setProject((p) => ({ ...p, hiddenLayers: (p.hiddenLayers ?? []).includes(layer) ? (p.hiddenLayers ?? []).filter((l) => l !== layer) : [...(p.hiddenLayers ?? []), layer] }))
  const toggleLayerLocked = (layer: number) => setProject((p) => ({ ...p, lockedLayers: (p.lockedLayers ?? []).includes(layer) ? (p.lockedLayers ?? []).filter((l) => l !== layer) : [...(p.lockedLayers ?? []), layer] }))
  const addNextSerif = (it: YmmSerifItem) => {
    const start = Math.round((it.start + it.length + 0.1) * 10) / 10
    const ni = { id: ymmUid(), start, layer: it.layer, kind: 'serif', length: 3, charId: it.charId, text: '', koeEdit: null, voiceId: it.voiceId, speed: it.speed, pitch: it.pitch, intonation: it.intonation ?? 100, audioKey: null, showSubtitle: it.showSubtitle } satisfies YmmSerifItem
    setProject((p) => ({ ...p, items: [...p.items, ni] }))
    setSelectedId(ni.id)
    window.setTimeout(() => serifTextRef.current?.focus(), 60)
  }
  const exportProjectJson = () => {
    const blob = new Blob([JSON.stringify(project, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${project.name || 'wme-project'}.json`
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 4000)
    setStatusMsg('プロジェクトをJSONで保存しました（素材ファイル自体は含まれません）')
  }
  const importProjectJson = async (file: File) => {
    try {
      const d = JSON.parse(await file.text()) as YmmProject
      if (!d || !Array.isArray(d.items) || !Array.isArray(d.charas) || !d.settings) throw new Error('bad project')
      setProject({ ...d, updatedAt: Date.now() })
      setSelectedId(null)
      setTime(0)
      setStatusMsg('プロジェクトを読み込みました')
    } catch { setStatusMsg('プロジェクトファイルを読めませんでした') }
  }

  /* Undo/Redo（変更が落ち着いたら直前スナップショットを履歴に積む） */
  const prevSnapRef = useRef<YmmProject | null>(null)
  const undoStackRef = useRef<YmmProject[]>([])
  const redoStackRef = useRef<YmmProject[]>([])
  const applyingHistRef = useRef(false)
  if (prevSnapRef.current === null) prevSnapRef.current = project
  useEffect(() => {
    if (applyingHistRef.current) { applyingHistRef.current = false; prevSnapRef.current = project; return }
    const timer = window.setTimeout(() => {
      const prev = prevSnapRef.current
      if (prev && prev !== project) {
        undoStackRef.current = [...undoStackRef.current.slice(-49), prev]
        redoStackRef.current = []
        prevSnapRef.current = project
      }
    }, 450)
    return () => window.clearTimeout(timer)
  }, [project])
  const undo = useCallback(() => {
    const stack = undoStackRef.current
    const prev = stack[stack.length - 1]
    if (!prev) { setStatusMsg('これ以上戻れません'); return }
    undoStackRef.current = stack.slice(0, -1)
    redoStackRef.current = [...redoStackRef.current, project]
    applyingHistRef.current = true
    setProject(prev)
    setStatusMsg('元に戻しました')
  }, [project])
  const redo = useCallback(() => {
    const stack = redoStackRef.current
    const next = stack[stack.length - 1]
    if (!next) { setStatusMsg('これ以上進めません'); return }
    redoStackRef.current = stack.slice(0, -1)
    undoStackRef.current = [...undoStackRef.current, project]
    applyingHistRef.current = true
    setProject(next)
    setStatusMsg('やり直しました')
  }, [project])

  /* キーボードショートカット（YMM4風） */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
      if (typing) return
      if (el?.closest?.('.os-window') && !el?.closest?.('.wme-root')) return
      const mod = e.ctrlKey || e.metaKey
      if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return }
      if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return }
      if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); if (selected) duplicateItem(selected); return }
      if (mod && e.key.toLowerCase() === 'c') { if (selected) { clipboardRef.current = JSON.parse(JSON.stringify(selected)) as YmmItem; setStatusMsg('コピーしました') } return }
      if (mod && e.key.toLowerCase() === 'v') { e.preventDefault(); pasteItem(); return }
      if (e.key === ' ') { e.preventDefault(); if (time >= duration) setTime(0); setPlaying((v) => !v); return }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) { e.preventDefault(); deleteItem(selectedId); return }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); const d = (e.shiftKey ? 1 : 1 / project.settings.fps) * (e.key === 'ArrowLeft' ? -1 : 1); setPlaying(false); setTime(Math.max(0, Math.min(duration, Math.round((time + d) * 100) / 100))); return }
      if (e.key === 'Home') { setPlaying(false); setTime(0); return }
      if (e.key === 'End') { setPlaying(false); setTime(duration); return }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const pasteItem = () => {
    const src = clipboardRef.current
    if (!src) { setStatusMsg('コピーしたアイテムがありません'); return }
    const ni = JSON.parse(JSON.stringify(src)) as YmmItem
    ni.id = ymmUid()
    ni.start = Math.round(time * 10) / 10
    setProject((p) => ({ ...p, items: [...p.items, ni] }))
    setSelectedId(ni.id)
    setStatusMsg('貼り付けました')
  }
  const loadSample = () => {
    if (project.items.length > 0 && !confirm('現在のプロジェクトをサンプルに置き換えますか？（「元に戻す」で復元できます）')) return
    setProject(buildSampleProject())
    setSelectedId(null)
    setTime(0)
    setPlaying(false)
    setStatusMsg('サンプルプロジェクトを開きました')
  }

  const splitItem = (it: YmmItem) => {
    const rel = Math.round((time - it.start) * 100) / 100
    if (rel <= 0.05 || rel >= it.length - 0.05) {
      setStatusMsg('分割するには、再生位置をアイテムの内側に合わせてください')
      return
    }
    const secondId = ymmUid()
    setProject((p) => {
      const items: YmmItem[] = []
      for (const cur of p.items) {
        if (cur.id !== it.id) { items.push(cur); continue }
        const first = { ...cur, length: rel } as YmmItem
        const second = { ...cur, id: secondId, start: Math.round(time * 100) / 100, length: Math.round((cur.length - rel) * 100) / 100 } as YmmItem
        // キーフレームは境界の位置を補間して引き継ぐ
        const ckfs = (cur as YmmCharaItem).keyframes
        if (ckfs && ckfs.length > 0) {
          const pos = evalItemAnim(cur as YmmCharaItem, time)
          const boundary = { t: 0, x: pos.x, y: pos.y, scale: pos.scale, z: pos.z, rot: pos.rot, opacity: pos.opacity, easing: 'linear' as const }
          ;(first as YmmCharaItem).keyframes = [...ckfs.filter((k) => k.t < rel), { ...boundary, t: rel }]
          ;(second as YmmCharaItem).keyframes = [boundary, ...ckfs.filter((k) => k.t > rel).map((k) => ({ ...k, t: Math.round((k.t - rel) * 100) / 100 }))]
        }
        if (cur.kind === 'serif') (second as YmmSerifItem).audioOffset = (cur.audioOffset ?? 0) + rel
        if (cur.kind === 'audio') (second as YmmAudioItem).offset = (cur.offset ?? 0) + rel
        items.push(first, second)
      }
      return { ...p, items, updatedAt: Date.now() }
    })
    setSelectedId(secondId)
    setStatusMsg('アイテムを分割しました')
  }


  type SerifRow = { name: string; text: string; voiceId?: string; speed?: number; pitch?: number }
  const parseCsvRows = (text: string): string[][] => {
    const rows: string[][] = []
    let row: string[] = []
    let field = ''
    let inQuotes = false
    const src = text.replace(/^\uFEFF/, '')
    for (let i = 0; i < src.length; i++) {
      const c = src[i]
      if (inQuotes) {
        if (c === '"') {
          if (src[i + 1] === '"') { field += '"'; i++ } else inQuotes = false
        } else field += c
      } else if (c === '"') {
        inQuotes = true
      } else if (c === ',') {
        row.push(field); field = ''
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && src[i + 1] === '\n') i++
        row.push(field); field = ''
        rows.push(row); row = []
      } else field += c
    }
    if (field !== '' || row.length > 0) { row.push(field); rows.push(row) }
    return rows
  }
  /** セリフ行を再生ヘッド位置から順に自動配置する（CSVファイルから）。
      音声合成は搭載していないため、長さは文字数からの目安で置く（後から自由に調整できる）。 */
  const importSerifRows = async (rows: SerifRow[], label: string) => {
    const valid = rows.filter((r) => r.text && r.text.trim())
    if (valid.length === 0) { setStatusMsg('取り込めるセリフがありませんでした'); return }
    const palette = ['#e60012', '#2f6fd0', '#1f9d55', '#e8930c', '#8b5cf6', '#ec4899']
    const voices = ['f1', 'f2', 'm1', 'm2']
    const charas = [...project.charas]
    const findOrCreate = (name: string, v: SerifRow): YmmCharaDef => {
      const nm = (name || '').trim() || 'キャラ'
      const found = charas.find((c) => c.name === nm)
      if (found) return found
      const nc: YmmCharaDef = { id: ymmUid(), name: nm, voiceId: v.voiceId ?? voices[charas.length % voices.length], speed: v.speed ?? 100, pitch: v.pitch ?? 100, intonation: 100, color: palette[charas.length % palette.length], expressions: { '通常': [] } }
      charas.push(nc)
      return nc
    }
    const resolved = valid.map((r) => ({ r, ch: findOrCreate(r.name, r) }))
    if (charas.length !== project.charas.length) setProject((p) => ({ ...p, charas }))
    setImportOpen(false)
    let t = Math.round(time * 10) / 10
    const newItems: YmmSerifItem[] = []
    for (const { r, ch } of resolved) {
      const text = r.text.trim()
      const len = Math.max(1.2, Math.min(15, Math.round(text.length * 0.15 * 10) / 10))
      newItems.push({ id: ymmUid(), start: t, layer: 1, kind: 'serif', length: len, charId: ch.id, text, koeEdit: null, voiceId: r.voiceId ?? ch.voiceId, speed: r.speed ?? ch.speed ?? 100, pitch: r.pitch ?? ch.pitch ?? 100, intonation: ch.intonation ?? 100, audioKey: null, showSubtitle: true })
      t = Math.round((t + len + 0.1) * 10) / 10
    }
    setProject((p) => ({ ...p, items: [...p.items, ...newItems] }))
    setStatusMsg(`${label}：${resolved.length}件のセリフを配置しました（長さは文字数の目安です）`)
  }
  const importCsvText = (text: string, label: string) => {
    const rows: SerifRow[] = []
    if (text.includes(',')) {
      for (const cols of parseCsvRows(text)) {
        if (cols.every((c) => !c.trim())) continue
        if (cols.length >= 2) rows.push({ name: cols[0], text: cols[1] })
        else if (cols[0].trim()) rows.push({ name: '', text: cols[0] })
      }
    } else {
      for (const line of text.split(/\r?\n/)) if (line.trim()) rows.push({ name: '', text: line })
    }
    void importSerifRows(rows, label)
  }

  const openImport = () => { setImportOpen(true) }

  const addItem = (kind: YmmItem['kind']) => {
    const start = Math.round(time * 10) / 10
    const base = { id: ymmUid(), start, layer: 1 }
    let item: YmmItem
    if (kind === 'serif') {
      const ch = project.charas[0]
      item = { ...base, kind, length: 3, charId: ch?.id ?? '', text: 'セリフを入力', koeEdit: null, voiceId: ch?.voiceId ?? 'f1', speed: ch?.speed ?? 100, pitch: ch?.pitch ?? 100, intonation: ch?.intonation ?? 100, audioKey: null, showSubtitle: true } satisfies YmmSerifItem
    } else if (kind === 'chara') {
      item = { ...base, kind, length: 5, charId: project.charas[0]?.id ?? '', assetKey: '', isPsd: false, x: 0.5, y: 1, scale: 0.85, expression: '通常', lipSync: true } satisfies YmmCharaItem
    } else if (kind === 'image') {
      item = { ...base, kind, length: 5, assetKey: '', x: 0.5, y: 1, scale: 0.6, opacity: 1 }
    } else if (kind === 'text') {
      item = { ...base, kind, length: 3, text: 'テキスト', x: 0.5, y: 0.5, fontSize: 0.07, color: '#ffffff', bold: true }
    } else if (kind === 'camera') {
      item = { ...base, layer: 0, kind, length: 5, x: 0.5, y: 0.5, scale: 1 } satisfies YmmCameraItem
    } else if (kind === 'group') {
      item = { ...base, layer: 0, kind, length: 5, x: 0.5, y: 0.5, scale: 1, opacity: 1 } satisfies YmmGroupItem
    } else {
      item = { ...base, kind, length: 10, assetKey: '', name: 'BGM', volume: 0.7, loop: false } satisfies YmmAudioItem
    }
    setProject((p) => ({ ...p, items: [...p.items, item] }))
    setSelectedId(item.id)
  }

  /** ファイルが選ばれたときの入口：種類は拡張子・タイプで判定する */
  const onFileChosen = async (file: File) => {
    const pending = pendingRef.current
    pendingRef.current = null
    const isPsd = /\.psd$/i.test(file.name)
    const isAudioFile = file.type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|opus|flac)$/i.test(file.name)
    const isImageFile = file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(file.name)
    if (pending?.mode === 'replace') {
      const it = project.items.find((i) => i.id === pending.itemId)
      if (!it) return
      if (it.kind === 'audio' && !isAudioFile) { setStatusMsg('音声ファイルを選んでください'); return }
      if (it.kind === 'image' && !isImageFile) { setStatusMsg('画像ファイルを選んでください'); return }
      if (it.kind === 'chara' && !isPsd && !isImageFile) { setStatusMsg('画像かPSDファイルを選んでください'); return }
      await assignAsset(it, file)
      return
    }
    const start = Math.round(time * 10) / 10
    const base = { id: ymmUid(), start, layer: 1 }
    let item: YmmItem
    if (isAudioFile) {
      item = { ...base, kind: 'audio', length: 10, assetKey: '', name: file.name, volume: 0.7, loop: false } satisfies YmmAudioItem
    } else if (isPsd) {
      item = { ...base, kind: 'chara', length: 5, charId: project.charas[0]?.id ?? '', assetKey: '', isPsd: true, x: 0.5, y: 1, scale: 0.85, expression: '通常', lipSync: true } satisfies YmmCharaItem
    } else if (isImageFile) {
      if (pending?.kind === 'image') {
        item = { ...base, kind: 'image', length: 5, assetKey: '', x: 0.5, y: 1, scale: 0.6, opacity: 1 }
      } else {
        item = { ...base, kind: 'chara', length: 5, charId: project.charas[0]?.id ?? '', assetKey: '', isPsd: false, x: 0.5, y: 1, scale: 0.85, expression: '通常', lipSync: true } satisfies YmmCharaItem
      }
    } else {
      setStatusMsg('対応していないファイルです（PSD／画像／音声を選んでください）')
      return
    }
    setProject((p) => ({ ...p, items: [...p.items, item] }))
    setSelectedId(item.id)
    await assignAsset(item, file)
  }

  /** 素材ファイルをアイテムへ割り当て（端末内 IndexedDB に保存） */
  const assignAsset = async (it: YmmItem, file: File) => {
    const buf = await file.arrayBuffer()
    const key = `asset_${ymmUid()}`
    await idbSet(key, buf, assetStore)
    if (it.kind === 'chara') {
      const isPsd = /\.psd$/i.test(file.name)
      patchItem(it.id, isPsd ? { assetKey: key, isPsd, psdKey: key } : { assetKey: key, isPsd })
      if (isPsd) {
        try {
          const doc = loadPsdDoc(buf.slice(0))
          psdRef.current.set(key, doc)
          if (doc.layers.length === 1 && doc.layers[0].name === '全体（合成済み）') {
            setStatusMsg('PSDを読み込みました（レイヤーを分けられなかったため、合成済み画像として表示します）')
          } else {
            setStatusMsg(`PSDを読み込みました（レイヤー${doc.layers.length}枚・初期表示）`)
          }
        } catch { setStatusMsg('PSDの解析に失敗しました') }
      } else {
        imagesRef.current.delete(key)
        await ensureImage(key)
      }
    } else if (it.kind === 'image') {
      imagesRef.current.delete(key)
      patchItem(it.id, { assetKey: key })
      await ensureImage(key)
    } else if (it.kind === 'audio') {
      patchItem(it.id, { assetKey: key, name: file.name })
      const bufAudio = await ensureBuffer(key)
      if (bufAudio) patchItem(it.id, { length: Math.max(0.5, Math.ceil(bufAudio.duration * 10) / 10) })
    }
    setAssetTick((v) => v + 1)
  }


  const previewSerif = async (it: YmmSerifItem) => {
    if (!it.audioKey) return
    const buf = await ensureBuffer(it.audioKey)
    if (!buf || !actxRef.current) return
    const ctx = actxRef.current
    if (ctx.state === 'suspended') await ctx.resume()
    const src = ctx.createBufferSource()
    src.buffer = buf
    src.connect(ctx.destination)
    src.start()
  }

  // 音声ミックス（書き出し共通：OfflineAudioContext で1本にまとめる）
  const mixAudio = async (): Promise<AudioBuffer> => {
    const SR = 44100
    // 音声ミックス（OfflineAudioContext）
    const off = new OfflineAudioContext(2, Math.ceil(duration * SR), SR)
    const mixOne = async (key: string, start: number, length: number, volume: number, loop: boolean, mediaOffset = 0, fadeIn = 0, fadeOut = 0, itemOffset = 0) => {
      const data = await idbGet(key, assetStore) as ArrayBuffer | undefined
      if (!data) return
      const buf = await off.decodeAudioData(data.slice(0))
      const src = off.createBufferSource()
      src.buffer = buf
      const g = off.createGain()
      src.connect(g); g.connect(off.destination)
      if (loop) g.gain.value = volume
      else applyFadeRamps(g.gain, volume, length, fadeIn, fadeOut, start, mediaOffset - itemOffset)
      if (loop) { src.loop = true; src.start(start, mediaOffset % buf.duration, length) }
      else if (mediaOffset < buf.duration) src.start(start, mediaOffset, length)
    }
    for (const it of project.items) {
      if ((project.hiddenLayers ?? []).includes(it.layer)) continue
      if (it.kind === 'serif' && it.audioKey) await mixOne(it.audioKey, it.start, it.length, 1, false, it.audioOffset ?? 0)
      else if (it.kind === 'audio' && it.assetKey) await mixOne(it.assetKey, it.start, it.length, it.volume, it.loop, it.offset ?? 0, it.fadeIn ?? 0, it.fadeOut ?? 0, it.offset ?? 0)
    }
    return off.startRendering()
  }

  // ---------- 書き出しフォールバック（実時間キャプチャ方式） ----------
  // Safari 等で WebCodecs の音声エンコードが使えない／音声が入らない場合に使う。
  // キャンバスと音声を実時間で再生しながら MediaRecorder で録る。
  const exportCapture = async () => {
    const { cv, engine: capEngine } = await prepEngineCanvas(FW, FH)
    for (const it of project.items) {
      if (it.kind === 'chara') {
        if (it.isPsd) await ensurePsd(it.psdKey ?? it.assetKey)
        else await ensureImage(it.assetKey)
        for (const v of it.variants ?? []) await ensureImage(v.assetKey)
      } else if (it.kind === 'image') await ensureImage(it.assetKey)
    }
    const actx = new AudioContext()
    const dest = actx.createMediaStreamDestination()
    const t0 = actx.currentTime + 0.2
    for (const it of project.items) {
      const key = it.kind === 'serif' ? it.audioKey : it.kind === 'audio' ? it.assetKey : null
      if (!key) continue
      const buf = await ensureBuffer(key)
      if (!buf) continue
      const src = actx.createBufferSource()
      src.buffer = buf
      const g = actx.createGain()
      src.connect(g); g.connect(dest)
      if (it.kind === 'audio' && !it.loop && ((it.fadeIn ?? 0) > 0 || (it.fadeOut ?? 0) > 0)) {
        applyFadeRamps(g.gain, it.volume, it.length, it.fadeIn ?? 0, it.fadeOut ?? 0, t0 + it.start, 0)
      } else {
        g.gain.value = it.kind === 'audio' ? it.volume : 1
      }
      const mediaOffset = it.kind === 'serif' ? (it.audioOffset ?? 0) : it.kind === 'audio' ? (it.offset ?? 0) : 0
      try {
        if (it.kind === 'audio' && it.loop) {
          src.loop = true
          src.start(t0 + it.start, mediaOffset % buf.duration, it.length)
        } else if (mediaOffset < buf.duration) {
          src.start(t0 + it.start, mediaOffset, it.length)
        }
      } catch { /* ignore */ }
    }
    const vstream = cv.captureStream(project.settings.fps)
    const stream = new MediaStream([...vstream.getVideoTracks(), ...dest.stream.getAudioTracks()])
    const mimes = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm']
    const mime = mimes.find((m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m))
    if (!mime) {
      await actx.close().catch(() => undefined)
      throw new Error('この端末では書き出し方式（MediaRecorder）も使えません')
    }
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000, audioBitsPerSecond: 128_000 })
    const chunks: Blob[] = []
    rec.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data) }
    const stopped = new Promise<void>((res) => { rec.onstop = () => res() })
    drawWithEngine(cv, project, 0, capEngine)
    rec.start(250)
    const startAt = performance.now()
    await new Promise<void>((resolve) => {
      const tick = () => {
        const el = (performance.now() - startAt) / 1000
        if (exportCancelRef.current || el >= duration + 0.25) { resolve(); return }
        drawWithEngine(cv, project, Math.min(el, duration), capEngine)
        setExporting(Math.min(1, el / duration))
        requestAnimationFrame(tick)
      }
      tick()
    })
    rec.stop()
    await stopped
    await actx.close().catch(() => undefined)
    if (exportCancelRef.current) { setStatusMsg('書き出しを中止しました'); return }
    const isWebm = mime.startsWith('video/webm')
    const blob = new Blob(chunks, { type: isWebm ? 'video/webm' : 'video/mp4' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${project.name || 'wme'}.${isWebm ? 'webm' : 'mp4'}`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    setStatusMsg(isWebm ? 'WebMで書き出しました（この環境はMP4書き出し非対応のため）' : 'MP4を書き出しました（キャプチャ方式）')
    notifyOs('書き出しました（キャプチャ方式）', 'wme')
  }

  // ---------- MP4書き出し（出力エンジンで振り分け） ----------
  const exportMp4 = async () => {
    if (exportEngine === 'ffmpeg') { await exportViaFfmpeg(); return }
    await exportViaWebCodecs()
  }

  // ---------- MP4書き出し（WebCodecs + mp4-muxer） ----------
  const exportViaWebCodecs = async () => {
    const W = window as unknown as Record<string, unknown>
    if (!W.VideoEncoder || !W.AudioEncoder) {
      // WebCodecs が無い環境（Safari等）はキャプチャ方式へ
      if (typeof MediaRecorder !== 'undefined') {
        setExporting(0)
        exportCancelRef.current = false
        try {
          await exportCapture()
        } catch (e) {
          setStatusMsg(e instanceof Error && e.message ? `書き出しに失敗：${e.message}` : '書き出しに失敗しました')
        } finally {
          setExporting(null)
        }
        return
      }
      setStatusMsg('この端末・ブラウザは WebCodecs に未対応のため書き出せません（Chrome系で開いてください）')
      return
    }
    setExporting(0)
    exportCancelRef.current = false
    setStatusMsg('書き出しの準備中…')
    try {
      const { Muxer, ArrayBufferTarget } = await import('mp4-muxer')
      const fps = project.settings.fps
      const totalFrames = Math.max(1, Math.round(duration * fps))
      const SR = 44100
      const mixed = await mixAudio()

      // 素材を全部読み込んでおく
      for (const it of project.items) {
        if (it.kind === 'chara') {
          if (it.isPsd) await ensurePsd(it.psdKey ?? it.assetKey)
          else await ensureImage(it.assetKey)
          for (const v of it.variants ?? []) await ensureImage(v.assetKey)
        }
        else if (it.kind === 'image') await ensureImage(it.assetKey)
      }
      const muxer = new Muxer({
        target: new ArrayBufferTarget(),
        video: { codec: 'avc', width: FW, height: FH },
        audio: { codec: 'aac', sampleRate: SR, numberOfChannels: 2 },
        fastStart: 'in-memory',
        firstTimestampBehavior: 'offset',
      })
      let videoError: unknown = null
      const videoEncoder = new VideoEncoder({
        output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
        error: (e) => { videoError = e },
      })
      videoEncoder.configure({
        codec: FH >= 1080 ? 'avc1.640033' : FH >= 720 ? 'avc1.640028' : 'avc1.64001f',
        width: FW, height: FH, framerate: fps,
        bitrate: Math.min(12_000_000, Math.max(800_000, Math.round(FW * FH * fps * 0.15))),
      })
      let audioChunks = 0
      let audioError: unknown = null
      const audioEncoder = new AudioEncoder({
        output: (chunk, meta) => { audioChunks++; muxer.addAudioChunk(chunk, meta) },
        error: (e) => { audioError = e },
      })
      const audioCfg: AudioEncoderConfig = { codec: 'mp4a.40.2', sampleRate: SR, numberOfChannels: 2, bitrate: 128_000 }
      const audioSupport = await AudioEncoder.isConfigSupported(audioCfg)
      if (!audioSupport.supported) throw new Error('この端末はAAC音声の書き出しに未対応です')
      audioEncoder.configure(audioCfg)
      // 音声素材があるのにミックスが無音なら、素材読み込み失敗として止める
      const hasAudioItems = project.items.some((i) => (i.kind === 'serif' && i.audioKey) || (i.kind === 'audio' && i.assetKey))
      const ch0 = mixed.getChannelData(0)
      const ch1 = mixed.numberOfChannels > 1 ? mixed.getChannelData(1) : ch0
      let peak = 0
      for (let i = 0; i < ch0.length; i += 16) peak = Math.max(peak, Math.abs(ch0[i]))
      if (hasAudioItems && peak < 0.001) throw new Error('音声素材を読み込めませんでした')
      // 音声エンコード（s16インターリーブ：端末のAACエンコーダで最も互換性が高い形式）
      const CHUNK = 2048
      for (let offFrames = 0; offFrames < mixed.length; offFrames += CHUNK) {
        const n = Math.min(CHUNK, mixed.length - offFrames)
        const data = new Int16Array(n * 2)
        for (let i = 0; i < n; i++) {
          data[i * 2] = Math.round(Math.max(-1, Math.min(1, ch0[offFrames + i])) * 32767)
          data[i * 2 + 1] = Math.round(Math.max(-1, Math.min(1, ch1[offFrames + i])) * 32767)
        }
        const ad = new AudioData({
          format: 's16', sampleRate: SR, numberOfFrames: n, numberOfChannels: 2,
          timestamp: Math.round((offFrames / SR) * 1e6),
          data: data.buffer as ArrayBuffer,
        })
        audioEncoder.encode(ad)
        ad.close()
      }
      await audioEncoder.flush()
      if (audioError) throw audioError
      if (hasAudioItems && audioChunks === 0) throw new Error('音声のエンコードに失敗しました')
      // 映像エンコード
      const { cv, engine: encEngine } = await prepEngineCanvas(FW, FH)
      const copyCv = encEngine === 'legacy' ? null : document.createElement('canvas')
      if (copyCv) { copyCv.width = FW; copyCv.height = FH }
      const copyCtx = copyCv ? copyCv.getContext('2d') : null
      if (copyCv && !copyCtx) throw new Error('canvas')
      for (let i = 0; i < totalFrames; i++) {
        if (exportCancelRef.current) { setStatusMsg('書き出しを中止しました'); setExporting(null); return }
        const t = i / fps
        if (!drawWithEngine(cv, project, t, encEngine)) throw new Error('フレーム描画に失敗しました')
        let frameSrc: HTMLCanvasElement = cv
        if (copyCv && copyCtx) { copyCtx.drawImage(cv, 0, 0); frameSrc = copyCv }
        const frame = new VideoFrame(frameSrc, { timestamp: Math.round((i / fps) * 1e6), duration: Math.round(1e6 / fps) })
        videoEncoder.encode(frame, { keyFrame: i % (fps * 2) === 0 })
        frame.close()
        if (videoEncoder.encodeQueueSize > 6) {
          await new Promise((r) => { const f = () => { videoEncoder.removeEventListener('dequeue', f); r(null) }; videoEncoder.addEventListener('dequeue', f) })
        }
        if (i % 10 === 0) setExporting(i / totalFrames)
      }
      await videoEncoder.flush()
      if (videoError) throw videoError
      muxer.finalize()
      const outBuffer = (muxer.target as InstanceType<typeof ArrayBufferTarget>).buffer
      // 最終チェック：音声素材があるのに音声トラックが無い／空なら、無音ファイルを渡さずキャプチャ方式へ切り替える
      if (hasAudioItems && mp4AudioSampleCount(outBuffer) <= 0) {
        throw Object.assign(new Error('書き出したMP4に音声トラックが含まれていませんでした'), { code: 'NO_AUDIO_TRACK' })
      }
      const blob = new Blob([outBuffer], { type: 'video/mp4' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `${project.name || 'wme'}.mp4`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 5000)
      setStatusMsg('MP4を書き出しました')
      notifyOs('MP4を書き出しました', 'wme')
    } catch (e) {
      if ((e as { code?: string } | null)?.code === 'NO_AUDIO_TRACK' && typeof MediaRecorder !== 'undefined') {
        // 通常方式で音声が入らなかった（Safari等）→ キャプチャ方式で書き直す
        setStatusMsg('通常方式では音声が入らなかったため、キャプチャ方式で書き出します（実時間かかります）')
        try {
          await exportCapture()
        } catch (e2) {
          setStatusMsg(e2 instanceof Error && e2.message ? `書き出しに失敗：${e2.message}` : '書き出しに失敗しました')
        }
        return
      }
      setStatusMsg(e instanceof Error && e.message ? `書き出しに失敗：${e.message}` : '書き出しに失敗しました')
    } finally {
      setExporting(null)
    }
  }

  // ---------- MP4書き出し（FFmpeg.wasm） ----------
  const exportGif = async () => {
    if (duration > 20) { setStatusMsg('GIFは20秒までのクリップ向けです（範囲を短くしてください）'); return }
    setExporting(0)
    exportCancelRef.current = false
    setStatusMsg('GIFライブラリを読み込んでいます…')
    try {
      const [GIF, workerScript] = await Promise.all([loadGifCtor(), loadGifWorkerUrl()])
      for (const it of project.items) {
        if (it.kind === 'chara') {
          if (it.isPsd) await ensurePsd(it.psdKey ?? it.assetKey)
          else await ensureImage(it.assetKey)
          for (const v of it.variants ?? []) await ensureImage(v.assetKey)
        } else if (it.kind === 'image') await ensureImage(it.assetKey)
      }
      const gw = Math.min(FW, 480)
      const gh = Math.round(FH * (gw / FW))
      const { cv, engine: gifEngine } = await prepEngineCanvas(FW, FH)
      const frame = document.createElement('canvas')
      frame.width = gw; frame.height = gh
      const fctx = frame.getContext('2d')
      if (!fctx) throw new Error('canvas')
      const gif = new GIF({ workers: 2, quality: 12, width: gw, height: gh, workerScript, background: '#101014', dither: false })
      const fps = 12
      const total = Math.max(1, Math.round(duration * fps))
      for (let i = 0; i < total; i++) {
        if (exportCancelRef.current) { setStatusMsg('書き出しを中止しました'); return }
        if (!drawWithEngine(cv, project, i / fps, gifEngine)) throw new Error('フレーム描画に失敗しました')
        fctx.drawImage(cv, 0, 0, gw, gh)
        gif.addFrame(fctx, { copy: true, delay: Math.round(1000 / fps) })
        if (i % 4 === 0) setExporting((i / total) * 0.8)
      }
      setStatusMsg('GIFを生成中…')
      const blob = await new Promise<Blob>((resolve, reject) => {
        gif.on('progress', (p: number) => setExporting(0.8 + p * 0.2))
        gif.on('finished', (b: Blob) => resolve(b))
        gif.on('abort', () => reject(new Error('GIF生成が中断されました')))
        gif.render()
      })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `${project.name || 'wme'}.gif`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 5000)
      setStatusMsg('GIFを書き出しました（音声は含まれません）')
      notifyOs('GIFを書き出しました', 'wme')
    } catch (e) {
      if (exportCancelRef.current) setStatusMsg('書き出しを中止しました')
      else setStatusMsg(e instanceof Error && e.message ? `GIF書き出しに失敗：${e.message}` : 'GIF書き出しに失敗しました')
    } finally {
      setExporting(null)
    }
  }

  const exportViaFfmpeg = async () => {
    if (duration > 90) { setStatusMsg('FFmpeg版は90秒までの動画向けです（長い動画は従来版で書き出してください）'); return }
    setExporting(0)
    exportCancelRef.current = false
    setStatusMsg('FFmpegを読み込んでいます…（初回のみ約30MB）')
    let ff: { writeFile: (n: string, d: Uint8Array) => Promise<unknown>; readFile: (n: string) => Promise<unknown>; exec: (a: string[]) => Promise<number>; deleteFile: (n: string) => Promise<unknown>; on: (ev: string, cb: (e: { progress: number }) => void) => void } | null = null
    let totalFrames = 0
    try {
      ff = await loadFfmpeg()
      if (!ff) throw new Error('FFmpegの読み込みに失敗しました')
      for (const it of project.items) {
        if (it.kind === 'chara') {
          if (it.isPsd) await ensurePsd(it.psdKey ?? it.assetKey)
          else await ensureImage(it.assetKey)
          for (const v of it.variants ?? []) await ensureImage(v.assetKey)
        } else if (it.kind === 'image') await ensureImage(it.assetKey)
      }
      const mixed = await mixAudio()
      await ff.writeFile('audio.wav', encodeWav(mixed))
      const fps = project.settings.fps
      totalFrames = Math.max(1, Math.round(duration * fps))
      const { cv, engine: ffEngine } = await prepEngineCanvas(FW, FH)
      const copyCv = document.createElement('canvas')
      copyCv.width = FW; copyCv.height = FH
      const copyCtx = copyCv.getContext('2d')
      if (!copyCtx) throw new Error('canvas')
      ff.on('progress', ({ progress }: { progress: number }) => setExporting(0.75 + Math.min(1, Math.max(0, progress)) * 0.25))
      for (let i = 0; i < totalFrames; i++) {
        if (exportCancelRef.current) { setStatusMsg('書き出しを中止しました'); return }
        const t = i / fps
        if (!drawWithEngine(cv, project, t, ffEngine)) throw new Error('フレーム描画に失敗しました')
        copyCtx.drawImage(cv, 0, 0)
        const blob = await new Promise<Blob | null>((r) => copyCv.toBlob(r, 'image/jpeg', 0.82))
        if (!blob) throw new Error('フレーム変換に失敗しました')
        await ff.writeFile(`f${String(i).padStart(5, '0')}.jpg`, new Uint8Array(await blob.arrayBuffer()))
        if (i % 5 === 0) setExporting((i / totalFrames) * 0.75)
      }
      setStatusMsg('FFmpegでエンコード中…')
      const code = await ff.exec(['-framerate', String(fps), '-i', 'f%05d.jpg', '-i', 'audio.wav', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-shortest', 'out.mp4'])
      if (exportCancelRef.current) { setStatusMsg('書き出しを中止しました'); return }
      if (code !== 0) throw new Error('FFmpegのエンコードに失敗しました')
      const data = await ff.readFile('out.mp4')
      const blob = new Blob([data as unknown as BlobPart], { type: 'video/mp4' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `${project.name || 'wme'}.mp4`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 5000)
      setStatusMsg('MP4を書き出しました（FFmpeg）')
      notifyOs('MP4を書き出しました', 'wme')
    } catch (e) {
      if (exportCancelRef.current) setStatusMsg('書き出しを中止しました')
      else setStatusMsg(e instanceof Error && e.message ? `書き出しに失敗：${e.message}` : '書き出しに失敗しました')
    } finally {
      if (ff) {
        try {
          await ff.deleteFile('audio.wav')
          await ff.deleteFile('out.mp4')
          for (let i = 0; i < totalFrames; i++) await ff.deleteFile(`f${String(i).padStart(5, '0')}.jpg`)
        } catch { /* ignore */ }
      }
      setExporting(null)
    }
  }

  // ---------- 再生位置（赤棒）のスクラブ ----------
  const seekFromClientX = (clientX: number, el: HTMLElement) => {
    const rect = el.getBoundingClientRect()
    const t = Math.min(duration, Math.max(0, (clientX - rect.left) / pxPerSec))
    setPlaying(false)
    setTime(Math.round(t * 20) / 20)
  }
  const scrubbedRef = useRef(false)
  const onScrubPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.wme-item')) return // アイテム操作とは分ける
    scrubbedRef.current = true // 直後のクリックで選択解除しない
    const el = e.currentTarget
    seekFromClientX(e.clientX, el)
    const move = (ev: PointerEvent) => seekFromClientX(ev.clientX, el)
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  // ---------- プレビュー上のドラッグ配置 ----------
  const canvasDragRef = useRef<{ id: string; dx: number; dy: number; rel: number } | null>(null)
  const applyDragPos = (it: YmmItem, x: number, y: number, rel: number) => {
    if (it.kind !== 'chara' && it.kind !== 'image' && it.kind !== 'text') return
    const nx = Math.min(1.2, Math.max(-0.2, Math.round(x * 200) / 200))
    const ny = Math.min(1.2, Math.max(-0.2, Math.round(y * 200) / 200))
    if ((it.kind === 'chara' || it.kind === 'image' || it.kind === 'text') && it.keyframes && it.keyframes.length > 0) {
      // キーフレーム使用中は、再生ヘッド位置のキーを自動で打つ／更新する
      const cur = evalItemAnim(it, it.start + rel)
      const kfs = [...it.keyframes]
      const idx = kfs.findIndex((k) => Math.abs(k.t - rel) < 0.03)
      const kf: YmmKeyframe = { t: Math.max(0, rel), x: nx, y: ny, scale: cur.scale, z: cur.z, rot: cur.rot, opacity: cur.opacity, easing: idx >= 0 ? kfs[idx].easing : 'smooth' }
      if (idx >= 0) kfs[idx] = kf
      else kfs.push(kf)
      kfs.sort((a, b) => a.t - b.t)
      patchItem(it.id, { keyframes: kfs })
    } else {
      patchItem(it.id, { x: nx, y: ny })
    }
  }
  const onCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const cv = canvasRef.current
    if (!cv) return
    const proj = projectRef.current
    const toLogical = (clientX: number, clientY: number) => {
      const rect = cv.getBoundingClientRect()
      const scale = Math.min(rect.width / FW, rect.height / FH)
      const cw = FW * scale
      const ch = FH * scale
      const ox = rect.left + (rect.width - cw) / 2
      const oy = rect.top + (rect.height - ch) / 2
      return { x: (clientX - ox) / cw, y: (clientY - oy) / ch }
    }
    const p = toLogical(e.clientX, e.clientY)
    const imgs = frameImages(proj, time)
    const items = activeItems(proj, time).filter((i) => i.kind === 'chara' || i.kind === 'image' || i.kind === 'text')
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]
      let cx = 0, top = 0, w = 0, h = 0
      if (it.kind === 'text') {
        const size = it.fontSize * FH
        w = Math.max(70, it.text.length * size * 0.95)
        h = size * 1.6
        cx = it.x * FW
        top = it.y * FH - h / 2
      } else {
        const pos = evalItemPos(it, time)
        const img = imgs.get(it.assetKey)
        h = pos.scale * FH
        w = img ? (img.width / img.height) * h : h * 0.62
        cx = pos.x * FW
        top = pos.y * FH - h
      }
      const fx = p.x * FW
      const fy = p.y * FH
      if (fx >= cx - w / 2 && fx <= cx + w / 2 && fy >= top && fy <= top + h) {
        setSelectedId(it.id)
        const curPos = it.kind === 'text' ? { x: it.x, y: it.y } : evalItemPos(it, time)
        canvasDragRef.current = {
          id: it.id, dx: curPos.x - p.x, dy: curPos.y - p.y,
          rel: Math.round((time - it.start) * 20) / 20,
        }
        const move = (ev: PointerEvent) => {
          const d = canvasDragRef.current
          if (!d) return
          const target = projectRef.current.items.find((x) => x.id === d.id)
          if (!target) return
          const lp = toLogical(ev.clientX, ev.clientY)
          applyDragPos(target, lp.x + d.dx, lp.y + d.dy, d.rel)
        }
        const up = () => {
          canvasDragRef.current = null
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
        return
      }
    }
  }

  // タイムライン上のドラッグ
  const dragRef = useRef<{ id: string; mode: 'move' | 'resize'; startX: number; origStart: number; origLen: number } | null>(null)
  const onItemPointerDown = (e: React.PointerEvent, it: YmmItem, mode: 'move' | 'resize') => {
    e.stopPropagation()
    if ((project.lockedLayers ?? []).includes(it.layer)) { setSelectedId(it.id); setStatusMsg(`レイヤー${it.layer}はロック中です`); return }
    setSelectedId(it.id)
    dragRef.current = { id: it.id, mode, startX: e.clientX, origStart: it.start, origLen: it.length }
    const move = (ev: PointerEvent) => {
      const d = dragRef.current
      if (!d) return
      const dt = (ev.clientX - d.startX) / pxPerSec
      if (d.mode === 'move') {
        const patch: Partial<YmmItem> = { start: Math.max(0, Math.round((d.origStart + dt) * 10) / 10) }
        if (snap) {
          const cur = patch.start as number
          const targets: number[] = [time]
          for (const o of projectRef.current.items) { if (o.id !== d.id) targets.push(o.start, o.start + o.length) }
          for (const tg of targets) {
            if (Math.abs(cur - tg) < 0.15) { patch.start = Math.round(tg * 10) / 10; break }
            if (Math.abs(cur + d.origLen - tg) < 0.15) { patch.start = Math.max(0, Math.round((tg - d.origLen) * 10) / 10); break }
          }
        }
        // 上下ドラッグでレイヤー移動：指の下にあるトラックのレイヤーへ
        const el = document.elementFromPoint(ev.clientX, ev.clientY)
        const track = el instanceof Element ? el.closest('.wme-track') : null
        if (track) {
          const lay = Number(track.getAttribute('data-layer'))
          if (!Number.isNaN(lay)) patch.layer = lay
        }
        patchItem(d.id, patch)
      } else {
        patchItem(d.id, { length: Math.max(0.5, Math.round((d.origLen + dt) * 10) / 10) })
      }
    }
    const up = () => {
      dragRef.current = null
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}.${Math.floor((s % 1) * 10)}`
  const ruler = useMemo(() => {
    const marks: number[] = []
    for (let s = 0; s <= Math.ceil(duration); s += 1) marks.push(s)
    return marks
  }, [duration])

  const toggleLayer = (list: string[] | undefined, name: string): string[] => {
    const cur = list ?? []
    return cur.includes(name) ? cur.filter((n) => n !== name) : [...cur, name]
  }
  const [exprEdit, setExprEdit] = useState('通常')
  const [newExprName, setNewExprName] = useState('')

  // キーフレーム編集（立ち絵・画像・テキスト・カメラ制御・グループ制御）
  const ANIM_KINDS: YmmItem['kind'][] = ['chara', 'image', 'text', 'camera', 'group']
  const sortedKfs: YmmKeyframe[] = selected && ANIM_KINDS.includes(selected.kind)
    ? [...((selected as YmmCharaItem).keyframes ?? [])].sort((a, b) => a.t - b.t) : []
  const hasKfs = sortedKfs.length > 0
  const updateKfs = (next: YmmKeyframe[]) => { if (selected) patchItem(selected.id, { keyframes: next }) }
  const addKeyAtPlayhead = () => {
    if (!selected || !ANIM_KINDS.includes(selected.kind)) return
    const rel = Math.min(selected.length, Math.max(0, Math.round((time - selected.start) * 20) / 20))
    const cur = evalItemAnim(selected as YmmCharaItem, time)
    const kfs = [...sortedKfs]
    const idx = kfs.findIndex((k) => Math.abs(k.t - rel) < 0.03)
    const kf: YmmKeyframe = { t: rel, x: cur.x, y: cur.y, scale: cur.scale, z: cur.z, rot: cur.rot, opacity: cur.opacity, easing: idx >= 0 ? kfs[idx].easing : 'smooth' }
    if (idx >= 0) kfs[idx] = kf
    else kfs.push(kf)
    if (sortedKfs.length === 0 && rel > 0) {
      kfs.push({ t: 0, x: cur.x, y: cur.y, scale: cur.scale, z: cur.z, rot: cur.rot, opacity: cur.opacity, easing: 'smooth' })
    }
    kfs.sort((a, b) => a.t - b.t)
    updateKfs(kfs)
  }
  const selectedEffects: YmmEffect[] = selected && (selected.kind === 'chara' || selected.kind === 'image' || selected.kind === 'text') ? (selected.effects ?? []) : []
  const patchEffect = (efId: string, patch: Partial<YmmEffect>) => {
    if (!selected) return
    patchItem(selected.id, { effects: selectedEffects.map((x) => (x.id === efId ? { ...x, ...patch } : x)) })
  }
  const addEffect = (type: YmmEffectType) => {
    if (!selected) return
    const defaults: Record<YmmEffectType, Partial<YmmEffect>> = {
      shadow: { color: '#000000', blur: 0.02, x: 0.008, y: 0.008 },
      glow: { color: '#ffffff', blur: 0.03 },
      outline: { color: '#000000', size: 0.006 },
      blur: { blur: 0.01 },
      color: { brightness: 1, contrast: 1, saturate: 1, hue: 0 },
      invert: {},
      shake: { size: 0.008 },
    }
    const ef: YmmEffect = { id: ymmUid(), type, ...defaults[type] }
    patchItem(selected.id, { effects: [...selectedEffects, ef] })
  }
  const onKfMarkerDown = (e: React.PointerEvent, it: YmmItem, origT: number) => {
    e.stopPropagation()
    e.preventDefault()
    setSelectedId(it.id)
    const startX = e.clientX
    let curT = origT
    let moved = false
    const move = (ev: PointerEvent) => {
      const nt = Math.min(it.length, Math.max(0, Math.round((origT + (ev.clientX - startX) / pxPerSec) * 20) / 20))
      if (nt === curT) return
      moved = true
      const item = projectRef.current.items.find((x) => x.id === it.id) as YmmCharaItem | undefined
      if (!item?.keyframes) return
      const next = item.keyframes.map((k) => (Math.abs(k.t - curT) < 0.03 ? { ...k, t: nt } : k)).sort((a, b) => a.t - b.t)
      curT = nt
      patchItem(it.id, { keyframes: next })
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      if (!moved) setTime(it.start + origT)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }
  const kfEditorNode = (
    <div className="card wme-kf">
      <div className="wme-psd-sec">キーフレーム（アニメーション）</div>
      {sortedKfs.length === 0 && <p className="hint">キーなし（固定配置）。現在時刻でキーを追加すると、キーとキーの間をアニメーションします。動き方（イージング）はキーごとに選べます。</p>}
      {sortedKfs.map((k, i) => (
        <div key={i} className="wme-kfrow">
          <label>時刻<NumField min={0} step={0.1} value={k.t} onCommit={(v) => { const n = [...sortedKfs]; n[i] = { ...k, t: v }; n.sort((a, b) => a.t - b.t); updateKfs(n) }} /></label>
          <label>X<NumField step={0.05} value={k.x} onCommit={(v) => { const n = [...sortedKfs]; n[i] = { ...k, x: v }; updateKfs(n) }} /></label>
          <label>Y<NumField step={0.05} value={k.y} onCommit={(v) => { const n = [...sortedKfs]; n[i] = { ...k, y: v }; updateKfs(n) }} /></label>
          <label>大きさ<NumField min={0.05} max={4} step={0.05} value={k.scale} onCommit={(v) => { const n = [...sortedKfs]; n[i] = { ...k, scale: v }; updateKfs(n) }} /></label>
          <label>Z<NumField min={-0.9} max={3} step={0.1} value={k.z ?? 0} onCommit={(v) => { const n = [...sortedKfs]; n[i] = { ...k, z: v }; updateKfs(n) }} /></label>
          <label>回転<NumField step={5} value={k.rot ?? 0} onCommit={(v) => { const n = [...sortedKfs]; n[i] = { ...k, rot: v }; updateKfs(n) }} /></label>
          <label>不透明度<NumField min={0} max={1} step={0.1} value={k.opacity ?? 1} onCommit={(v) => { const n = [...sortedKfs]; n[i] = { ...k, opacity: v }; updateKfs(n) }} /></label>
          <select className="select-input" value={k.easing} onChange={(e) => { const n = [...sortedKfs]; n[i] = { ...k, easing: e.target.value as YmmKeyframe['easing'] }; updateKfs(n) }} title="このキーから次のキーへの動き方（イージング）">
            <option value="linear">直線</option>
            <option value="smooth">滑らか</option>
            <option value="accel">加速</option>
            <option value="decel">減速</option>
            <option value="inout">加速→減速</option>
            <option value="back">バック</option>
            <option value="bounce">バウンス</option>
            <option value="bezier">ベジェ曲線</option>
          </select>
          <button className="button btn danger" onClick={() => updateKfs(sortedKfs.filter((_, j) => j !== i))}>✕</button>
          {k.easing === 'bezier' && <BezierEditor value={k.bezier ?? [0.42, 0, 0.58, 1]} onChange={(bz) => { const n = [...sortedKfs]; n[i] = { ...k, bezier: bz }; updateKfs(n) }} />}
        </div>
      ))}
      <div className="wme-genrow">
        <button className="button btn" onClick={addKeyAtPlayhead}>＋ 中間点を追加（現在時刻・動きはそのまま）</button>
        {hasKfs && <button className="button btn danger" onClick={() => updateKfs([])}>キー全削除</button>}
      </div>
    </div>
  )

  const previewNode = (
        <div className="wme-preview" ref={previewRef}>
          <canvas key={renderEngine} ref={canvasRef} width={FW} height={FH} className="wme-canvas" onPointerDown={onCanvasPointerDown} />
          <div className="wme-transport">
            <button className="button btn wme-transport-btn" onClick={() => setTime(0)}>⏮</button>
            <button className="button btn accent wme-play" onClick={() => { if (time >= duration) setTime(0); setPlaying(!playing) }}>{playing ? '⏸' : '▶'}<span className="wme-play-lb">{playing ? ' 一時停止' : ' 再生'}</span></button>
            <button className="button btn wme-transport-btn" onClick={() => { const el = previewRef.current; if (!el) return; if (document.fullscreenElement) void document.exitFullscreen(); else void el.requestFullscreen?.() }}>⛶</button>
            <span className="wme-time">{fmt(time)} / {fmt(duration)}</span>
            <input type="range" min={0} max={duration} step={0.05} value={time} onChange={(e) => { setPlaying(false); setTime(Number(e.target.value)) }} className="wme-seek" />
          </div>
          {statusMsg && <p className="hint" style={{ margin: 0 }}>{statusMsg}</p>}
        </div>
  )

  const editDef = project.charas.find((c) => c.id === charaEditId) ?? project.charas[0]
  const addCharaDef = () => {
    const palette = ['#e60012', '#2f6fd0', '#1f9d55', '#e8930c', '#8b5cf6', '#ec4899']
    const nc: YmmCharaDef = { id: ymmUid(), name: '新しいキャラ', voiceId: 'f1', speed: 100, pitch: 100, intonation: 100, color: palette[project.charas.length % palette.length], expressions: { '通常': [] } }
    setProject((p) => ({ ...p, charas: [...p.charas, nc] }))
    setCharaEditId(nc.id)
  }
  const dupCharaDef = () => {
    if (!editDef) return
    const nc: YmmCharaDef = { ...editDef, id: ymmUid(), name: `${editDef.name} のコピー` }
    setProject((p) => ({ ...p, charas: [...p.charas, nc] }))
    setCharaEditId(nc.id)
  }
  const delCharaDef = () => {
    if (!editDef || project.charas.length <= 1) return
    const rest = project.charas.filter((c) => c.id !== editDef.id)
    const fallbackId = rest[0].id
    setProject((p) => ({
      ...p,
      charas: p.charas.filter((c) => c.id !== editDef.id),
      items: p.items.map((it) => ('charId' in it && it.charId === editDef.id) ? { ...it, charId: fallbackId } : it),
      updatedAt: Date.now(),
    }))
    setCharaEditId(fallbackId)
  }

  return (
    <div className="wme-root" onClick={() => setItemCtx(null)} onDragOver={(e) => { e.preventDefault() }} onDrop={(e) => { e.preventDefault(); const files = Array.from(e.dataTransfer.files); if (files.length === 0) return; void (async () => { for (const f of files) { const isAudio = f.type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|opus|flac)$/i.test(f.name); pendingRef.current = { mode: 'add', kind: isAudio ? 'audio' : 'chara' }; await onFileChosen(f) } })() }}>
      {sideOpen && <div className="wme-side-backdrop" onClick={() => setSideOpen(false)} />}
      <aside className={`wme-sidebar${sideOpen ? ' open' : ''}`}>
        <div className="wme-side-head"><span>🧰 ツールボックス</span><button className="button btn wme-side-close" onClick={() => setSideOpen(false)}>✕</button></div>
        <ul className="list wme-side-list">
          <li className="list-header">アイテムを追加</li>
          {(Object.keys(KIND_LABEL) as YmmItem['kind'][]).map((k) => (
            <li key={k} className="list-item list-item--tappable" onClick={() => { addItem(k); setSideOpen(false) }}>
              <div className="list-item__left wme-side-ic">{KIND_ICON[k]}</div>
              <div className="list-item__center">{KIND_LABEL[k]}を追加</div>
            </li>
          ))}
          <li className="list-item list-item--tappable" onClick={() => { openImport(); setSideOpen(false) }}>
            <div className="list-item__left wme-side-ic">📄</div>
            <div className="list-item__center">セリフを取り込む（CSV/TXT）</div>
          </li>
          <li className="list-header">素材から追加</li>
          <label className="list-item list-item--tappable" htmlFor="wme-file-psd" onClick={() => { pendingRef.current = { mode: 'add', kind: 'chara' } }}>
            <div className="list-item__left wme-side-ic">🎭</div>
            <div className="list-item__center">PSD立ち絵</div>
          </label>
          <label className="list-item list-item--tappable" htmlFor="wme-file-img" onClick={() => { pendingRef.current = { mode: 'add', kind: 'chara' } }}>
            <div className="list-item__left wme-side-ic">🧍</div>
            <div className="list-item__center">画像立ち絵</div>
          </label>
          <label className="list-item list-item--tappable" htmlFor="wme-file-img" onClick={() => { pendingRef.current = { mode: 'add', kind: 'image' } }}>
            <div className="list-item__left wme-side-ic">🖼</div>
            <div className="list-item__center">画像</div>
          </label>
          <label className="list-item list-item--tappable" htmlFor="wme-file-audio" onClick={() => { pendingRef.current = { mode: 'add', kind: 'audio' } }}>
            <div className="list-item__left wme-side-ic">🎵</div>
            <div className="list-item__center">BGM・音声</div>
          </label>
          <li className="list-header">プロジェクト</li>
          <label className="list-item list-item--tappable" htmlFor="wme-json-open">
            <div className="list-item__left wme-side-ic">📁</div>
            <div className="list-item__center">プロジェクトを開く（JSON）</div>
          </label>
          <li className="list-item list-item--tappable" onClick={exportProjectJson}>
            <div className="list-item__left wme-side-ic">💾</div>
            <div className="list-item__center">プロジェクトを保存（JSON）</div>
          </li>
          <li className="list-item list-item--tappable" onClick={() => { setCharaEditId(project.charas[0]?.id ?? ''); setCharaModalOpen(true); setSideOpen(false) }}>
            <div className="list-item__left wme-side-ic">👥</div>
            <div className="list-item__center">キャラ設定</div>
          </li>
          <li className="list-item list-item--tappable" onClick={() => { loadSample(); setSideOpen(false) }}>
            <div className="list-item__left wme-side-ic">🎬</div>
            <div className="list-item__center">サンプルプロジェクト</div>
          </li>
          <li className="list-item list-item--tappable" onClick={() => { setHelpOpen(true); setSideOpen(false) }}>
            <div className="list-item__left wme-side-ic">？</div>
            <div className="list-item__center">使い方</div>
          </li>
          <li className="list-header">編集設定</li>
          <li className="list-item">
            <div className="list-item__center">描画エンジン</div>
            <div className="list-item__right">
              <select className="select-input" value={renderEngine} onChange={(e) => setRenderEngine(e.target.value as RenderEngine)}>
                <option value="legacy">従来版</option>
                <option value="webgl">WebGL</option>
                <option value="webgpu">WebGPU（試験的）</option>
              </select>
            </div>
          </li>
          <li className="list-item">
            <div className="list-item__center">出力エンジン</div>
            <div className="list-item__right">
              <select className="select-input" value={exportEngine} onChange={(e) => setExportEngine(e.target.value as ExportEngine)}>
                <option value="webcodecs">従来版</option>
                <option value="ffmpeg">FFmpeg</option>
              </select>
            </div>
          </li>
          <li className="list-item">
            <div className="list-item__center">タイムラインのスナップ</div>
            <div className="list-item__right"><label className="switch"><input type="checkbox" className="switch__input" checked={snap} onChange={(e) => setSnap(e.target.checked)} /><span className="switch__toggle"><span className="switch__handle"><span className="switch__touch"></span></span></span></label></div>
          </li>
        </ul>
      </aside>
      <button className="fab wme-fab" aria-label="ツールボックスを開く" onClick={(e) => { e.stopPropagation(); setSideOpen(true) }}>☰</button>
      <div className="wme-menubar">
        <label className="button btn wme-filelabel" htmlFor="wme-json-open">📁 開く</label>
        <input id="wme-json-open" type="file" accept=".json" style={{ display: 'none' }} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void importProjectJson(f) }} />
        <button className="button btn" onClick={exportProjectJson}>💾 保存(JSON)</button>
        <span className="wme-menu-sep" />
        <button className="button btn" onClick={undo}>↩ 元に戻す</button>
        <button className="button btn" onClick={redo}>↪ やり直し</button>
        <button className="button btn" disabled={!selected} onClick={() => selected && splitItem(selected)}>✂ 分割</button>
        <button className="button btn" disabled={!selected} onClick={() => selected && duplicateItem(selected)}>📄 複製</button>
        <button className="button btn" disabled={!selected} onClick={() => selectedId && deleteItem(selectedId)}>🗑 削除</button>
        <span className="wme-menu-sep" />
        <button className="button btn" onClick={() => { setCharaEditId(project.charas[0]?.id ?? ''); setCharaModalOpen(true) }}>👥 キャラ設定</button>
        <button className="button btn" onClick={loadSample}>🎬 サンプル</button>
        <button className="button btn" onClick={() => setHelpOpen(true)}>？ 使い方</button>
        <span className="wme-engine-pick">描画
          <select className="select-input" value={renderEngine} onChange={(e) => setRenderEngine(e.target.value as RenderEngine)} title="プレビューと書き出しの描画エンジン">
            <option value="legacy">従来版</option>
            <option value="webgl">WebGL</option>
            <option value="webgpu">WebGPU（試験的）</option>
          </select>
        </span>
        <span className="wme-engine-pick">出力
          <select className="select-input" value={exportEngine} onChange={(e) => setExportEngine(e.target.value as ExportEngine)} title="MP4書き出しのエンコード方式（FFmpegは90秒まで）">
            <option value="webcodecs">従来版</option>
            <option value="ffmpeg">FFmpeg</option>
          </select>
        </span>
        <span className="wme-menu-note">自動保存 {new Date(project.updatedAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })} ・ Space: 再生/停止 ・ Ctrl+Z: 元に戻す ・ Ctrl+C/V: コピー/貼り付け ・ ←→: コマ送り（Shiftで1秒）</span>
      </div>
      <div className="wme-head">
        <span className="wme-logo">🎞</span>
        <input className="wme-name" value={project.name} onChange={(e) => patchProject({ name: e.target.value })} />
        <div className="wme-seg-group"><span className="wme-seg-label">比率</span>
          <div className="segment wme-segment">
            {(['16:9', '9:16'] as const).map((a) => (
              <label key={a} className="segment__item">
                <input type="radio" name="wme-aspect" className="segment__input" checked={project.settings.aspect === a} onChange={() => patchProject({ settings: { ...project.settings, aspect: a } })} />
                <span className="segment__button">{a}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="wme-seg-group"><span className="wme-seg-label">画質</span>
          <div className="segment wme-segment">
            {([360, 480, 720, 1080] as const).map((r) => (
              <label key={r} className="segment__item">
                <input type="radio" name="wme-res" className="segment__input" checked={project.settings.res === r} onChange={() => patchProject({ settings: { ...project.settings, res: r } })} />
                <span className="segment__button">{r}p</span>
              </label>
            ))}
          </div>
        </div>
        <div className="wme-seg-group"><span className="wme-seg-label">fps</span>
          <div className="segment wme-segment">
            {([20, 24, 30] as const).map((f) => (
              <label key={f} className="segment__item">
                <input type="radio" name="wme-fps" className="segment__input" checked={project.settings.fps === f} onChange={() => patchProject({ settings: { ...project.settings, fps: f } })} />
                <span className="segment__button">{f}</span>
              </label>
            ))}
          </div>
        </div>
        <span className="wme-res">{FW}×{FH} / {project.settings.fps}fps</span>
        <button className="button btn" onClick={() => { if (confirm('プロジェクトを初期化しますか？')) { setProject(createProject()); setSelectedId(null); setTime(0) } }}>新規</button>
        {exporting === null
          ? <><button className="button button--cta btn accent" onClick={() => void exportMp4()}>🎞 MP4書き出し</button><button className="button btn" onClick={() => void exportGif()} title="アニメーションGIFで書き出し（20秒まで・音声なし）">🖼 GIF</button></>
          : <button className="button btn danger" onClick={() => { exportCancelRef.current = true; if (exportEngine === 'ffmpeg') resetFfmpeg() }}>書き出し中 {Math.round(exporting * 100)}%（中止）</button>}
        {exporting !== null && (
          <div className="progress-bar wme-export-progress"><div className="progress-bar__primary" style={{ width: `${Math.round(exporting * 100)}%` }} /></div>
        )}
        <button className="button btn" onClick={() => { if (popContainer) closePreviewWindow(); else openPreviewWindow() }}>{popContainer ? '🗔 プレビューを戻す' : '🗔 プレビューを別ウィンドウに'}</button>
      </div>

      <div className="wme-main">
{popContainer ? (
          <div className="wme-preview wme-preview-detached">
            <p className="hint" style={{ margin: 0 }}>プレビューは別ウィンドウで表示中です</p>
            <button className="button btn" onClick={closePreviewWindow}>ウィンドウを閉じてここに戻す</button>
          </div>
        ) : previewNode}
        {popContainer && createPortal(previewNode, popContainer)}

        <div className={selected ? "wme-props has-sel" : "wme-props"}>
          {selected ? (
            <>
              <div className="wme-props-title">{KIND_LABEL[selected.kind]}アイテム
                <span className="wme-props-actions">
                  <button className="button btn" onClick={() => setSelectedId(null)}>✕ 閉じる</button>
                  <button className="button btn danger" onClick={() => deleteItem(selected.id)}>削除</button>
                </span>
              </div>
              <label>開始（秒）<NumField min={0} step={0.1} value={selected.start} onCommit={(n) => patchItem(selected.id, { start: n })} /></label>
              <label>長さ（秒）<NumField min={0.5} step={0.1} value={selected.length} onCommit={(n) => patchItem(selected.id, { length: n })} /></label>
              <div className="wme-genrow">
                <button className="button btn" onClick={() => splitItem(selected)}>✂ 再生位置で分割</button>
                <button className="button btn" onClick={() => duplicateItem(selected)}>📄 複製</button>
                <button className="button btn" onClick={() => { clipboardRef.current = JSON.parse(JSON.stringify(selected)) as YmmItem; setStatusMsg('コピーしました') }}>📋 コピー</button>
                <button className="button btn" onClick={() => pasteItem()}>📥 貼り付け</button>
              </div>
              <label>レイヤー
                <select className="select-input" value={selected.layer} onChange={(e) => patchItem(selected.id, { layer: Number(e.target.value) })}>
                  {Array.from({ length: LAYERS }, (_, i) => <option key={i} value={i}>{i}</option>)}
                </select>
              </label>
              {(selected.kind === 'serif' || selected.kind === 'text') && (
                <><label>テキスト<textarea className="textarea" rows={3} ref={serifTextRef} value={selected.text} onChange={(e) => patchItem(selected.id, { text: e.target.value })} onKeyDown={(e) => { if (selected.kind === 'serif' && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); addNextSerif(selected as YmmSerifItem) } }} /></label>
                {selected.kind === 'serif' && <button className="button btn" onClick={() => addNextSerif(selected as YmmSerifItem)}>⏎ 次のセリフを追加（Enter）</button>}</>
              )}
              {selected.kind === 'serif' && (
                <>
                  <label>キャラ
                    <select className="select-input" value={selected.charId} onChange={(e) => patchItem(selected.id, { charId: e.target.value })}>
                      {project.charas.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  </label>
                  <label className="wme-check"><span className="switch"><input type="checkbox" className="switch__input" checked={selected.showSubtitle} onChange={(e) => patchItem(selected.id, { showSubtitle: e.target.checked })} /><span className="switch__toggle"><span className="switch__handle"><span className="switch__touch"></span></span></span></span> 字幕を表示</label>
                  <label>字幕フォント
                    <select className="select-input" value={selected.subFont ?? ''} onChange={(e) => patchItem(selected.id, { subFont: e.target.value })}>{fontOptions}</select>
                  </label>
                  <label>字幕サイズ（画面高さ比）<NumField min={0.02} max={0.12} step={0.002} value={selected.subSize ?? 0.052} onCommit={(n) => patchItem(selected.id, { subSize: n })} /></label>
                  <label>字幕色<input type="color" value={selected.subColor ?? '#ffffff'} onChange={(e) => patchItem(selected.id, { subColor: e.target.value })} /></label>
                  <label className="wme-check"><span className="switch"><input type="checkbox" className="switch__input" checked={selected.subBold !== false} onChange={(e) => patchItem(selected.id, { subBold: e.target.checked })} /><span className="switch__toggle"><span className="switch__handle"><span className="switch__touch"></span></span></span></span> 字幕を太字</label>
                  <label className="button btn wme-filelabel" htmlFor="wme-file-font">🔤 フォントを追加（TTF/OTF）</label>
                  {selected.audioKey && (
                    <div className="wme-genrow">
                      <button className="button btn" onClick={() => void previewSerif(selected)}>▶ 取り込み済み音声を試聴</button>
                    </div>
                  )}
                  <p className="hint">この単独版は音声合成（AquesTalk）を搭載していません。セリフは字幕として表示されます。長さはタイムラインで調整してください。</p>
                </>
              )}
              {(selected.kind === 'chara' || selected.kind === 'image') && (
                <>
                  {selected.kind === 'chara' && (
                    <label className="button btn wme-filelabel" htmlFor="wme-file-psd" onClick={() => { pendingRef.current = { mode: 'replace', itemId: selected.id } }}>🗂 PSDを読み込む</label>
                  )}
                  <label className="button btn wme-filelabel" htmlFor="wme-file-img" onClick={() => { pendingRef.current = { mode: 'replace', itemId: selected.id } }}>🖼 画像を読み込む</label>
                  {selected.kind === 'chara' && (
                    <label>キャラ
                      <select className="select-input" value={selected.charId} onChange={(e) => patchItem(selected.id, { charId: e.target.value })}>
                        {project.charas.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </select>
                    </label>
                  )}
                  {!hasKfs && (
                    <>
                      <label>X（0〜1）<NumField min={0} max={1} step={0.05} value={selected.x} onCommit={(n) => patchItem(selected.id, { x: n })} /></label>
                      <label>Y（0〜1）<NumField min={0} max={1} step={0.05} value={selected.y} onCommit={(n) => patchItem(selected.id, { y: n })} /></label>
                      <label>大きさ<NumField min={0.1} max={4} step={0.05} value={selected.scale} onCommit={(n) => patchItem(selected.id, { scale: n })} /></label>
                      <label>Z（奥行き）<NumField min={-0.9} max={3} step={0.1} value={selected.z ?? 0} onCommit={(n) => patchItem(selected.id, { z: n })} /></label>
                      <label>回転（度）<NumField step={5} value={selected.rot ?? 0} onCommit={(n) => patchItem(selected.id, { rot: n })} /></label>
                      <button className="button btn" onClick={() => {
                        const imgEl = imagesRef.current.get(selected.assetKey)
                        const fa = FW / FH
                        const ia = imgEl && imgEl.height > 0 ? imgEl.width / imgEl.height : fa
                        const s = Math.max(1, fa / ia)
                        patchItem(selected.id, { x: 0.5, y: 0.5 + s / 2, scale: s })
                      }}>🖼 背景にする（画面全体に広げる）</button>
                    </>
                  )}
                  {hasKfs && <p className="hint">キーフレーム使用中：位置は下のキー編集か、プレビューのドラッグ（自動でキーが打たれます）で変更します。</p>}
                  {(selected.kind === 'image' || selected.kind === 'chara') && (
                    <label>不透明度<NumField min={0} max={1} step={0.1} value={selected.opacity ?? 1} onCommit={(n) => patchItem(selected.id, { opacity: n })} /></label>
                  )}
                  {kfEditorNode}
                  {selected.kind === 'chara' && selected.isPsd && selectedCharaDef && (
                    <>
                      <label>表情
                        <select className="select-input" value={selected.expression} onChange={(e) => patchItem(selected.id, { expression: e.target.value })}>
                          {['通常', ...Object.keys(selectedCharaDef.expressions ?? {}).filter((n) => n !== '通常')].map((n) => <option key={n} value={n}>{n}</option>)}
                        </select>
                      </label>
                      <label className="wme-check"><span className="switch"><input type="checkbox" className="switch__input" checked={selected.lipSync} onChange={(e) => patchItem(selected.id, { lipSync: e.target.checked })} /><span className="switch__toggle"><span className="switch__handle"><span className="switch__touch"></span></span></span></span> 口パク（セリフ中 0.25秒切替）</label>
                      {selectedPsd ? (
                        <button className="button btn" onClick={() => setPsdModalOpen(true)}>🪟 PSDレイヤー設定を開く（{selectedPsd.layers.length}枚）</button>
                      ) : <p className="hint">PSDを解析中…</p>}
                    </>
                  )}
                  {selected.kind === 'chara' && (
                    <div className="card wme-kf">
                      <div className="wme-psd-sec">立ち絵画像（複数・切り替え）</div>
                      {((selected.variants ?? []).length > 0 || selected.isPsd) && (
                        <label>表示する画像
                          <select className="select-input" value={selected.variant ?? (selected.isPsd ? '__psd' : '')} onChange={(e) => {
                            if (e.target.value === '__psd') {
                              patchItem(selected.id, { variant: undefined, assetKey: selected.psdKey ?? selected.assetKey })
                              return
                            }
                            const v = (selected.variants ?? []).find((x) => x.name === e.target.value)
                            if (v) patchItem(selected.id, { variant: v.name, assetKey: v.assetKey })
                          }}>
                            {selected.isPsd && <option value="__psd">PSD（レイヤー合成）</option>}
                            {(selected.variants ?? []).map((v) => <option key={v.name} value={v.name}>{v.name}</option>)}
                          </select>
                        </label>
                      )}
                      <div className="wme-genrow">
                        <label className="button btn wme-filelabel" htmlFor="wme-file-variants" onClick={() => { variantTargetRef.current = selected.id }}>🖼 画像を追加（複数選択可）</label>
                        {selected.variant && (
                          <button className="button btn danger" onClick={() => {
                            const rest = (selected.variants ?? []).filter((v) => v.name !== selected.variant)
                            const next = rest[0]
                            patchItem(selected.id, next
                              ? { variants: rest, variant: next.name, assetKey: next.assetKey }
                              : selected.isPsd
                                ? { variants: rest, variant: undefined, assetKey: selected.psdKey ?? '' }
                                : { variants: [], variant: undefined, assetKey: '' })
                          }}>表示中の画像を削除</button>
                        )}
                      </div>
                      <p className="hint">表情差分などを複数入れて、ここで切り替えられます。PSD立ち絵では「PSD（レイヤー合成）」と画像差分を切り替えて使えます。</p>
                    </div>
                  )}
                </>
              )}
              {(selected.kind === 'chara' || selected.kind === 'image' || selected.kind === 'text') && (
                <div className="card wme-kf">
                  <div className="wme-psd-sec">エフェクト</div>
                  {selectedEffects.length === 0 && <p className="hint">エフェクトなし。下のボタンで追加できます。</p>}
                  {selectedEffects.map((ef) => (
                    <div key={ef.id} className="wme-kfrow">
                      <span className="wmea-fxname">{EFFECT_LABEL[ef.type]}</span>
                      {(ef.type === 'shadow' || ef.type === 'glow' || ef.type === 'outline') && (
                        <label>色<input type="color" value={ef.color ?? '#000000'} onChange={(e) => patchEffect(ef.id, { color: e.target.value })} /></label>
                      )}
                      {(ef.type === 'shadow' || ef.type === 'glow') && (
                        <label>ぼけ<NumField min={0} max={0.1} step={0.005} value={ef.blur ?? 0.02} onCommit={(n) => patchEffect(ef.id, { blur: n })} /></label>
                      )}
                      {ef.type === 'shadow' && (
                        <>
                          <label>ずれX<NumField step={0.004} value={ef.x ?? 0.008} onCommit={(n) => patchEffect(ef.id, { x: n })} /></label>
                          <label>ずれY<NumField step={0.004} value={ef.y ?? 0.008} onCommit={(n) => patchEffect(ef.id, { y: n })} /></label>
                        </>
                      )}
                      {ef.type === 'outline' && (
                        <label>太さ<NumField min={0.001} max={0.03} step={0.002} value={ef.size ?? 0.006} onCommit={(n) => patchEffect(ef.id, { size: n })} /></label>
                      )}
                      {ef.type === 'blur' && (
                        <label>ぼけ<NumField min={0} max={0.1} step={0.005} value={ef.blur ?? 0.01} onCommit={(n) => patchEffect(ef.id, { blur: n })} /></label>
                      )}
                      {ef.type === 'color' && (
                        <>
                          <label>明るさ<NumField min={0} max={2} step={0.05} value={ef.brightness ?? 1} onCommit={(n) => patchEffect(ef.id, { brightness: n })} /></label>
                          <label>コントラスト<NumField min={0} max={2} step={0.05} value={ef.contrast ?? 1} onCommit={(n) => patchEffect(ef.id, { contrast: n })} /></label>
                          <label>彩度<NumField min={0} max={2} step={0.05} value={ef.saturate ?? 1} onCommit={(n) => patchEffect(ef.id, { saturate: n })} /></label>
                          <label>色相<NumField min={-180} max={180} step={5} value={ef.hue ?? 0} onCommit={(n) => patchEffect(ef.id, { hue: n })} /></label>
                        </>
                      )}
                      {ef.type === 'shake' && (
                        <label>振幅<NumField min={0} max={0.05} step={0.002} value={ef.size ?? 0.008} onCommit={(n) => patchEffect(ef.id, { size: n })} /></label>
                      )}
                      <button className="button btn danger" onClick={() => patchItem(selected.id, { effects: selectedEffects.filter((x) => x.id !== ef.id) })}>✕</button>
                    </div>
                  ))}
                  <div className="wme-genrow">
                    {(Object.keys(EFFECT_LABEL) as YmmEffectType[]).map((tp) => (
                      <button key={tp} className="button btn" onClick={() => addEffect(tp)}>＋{EFFECT_LABEL[tp]}</button>
                    ))}
                  </div>
                </div>
              )}
              {selected.kind === 'audio' && (
                <>
                  <label className="button btn wme-filelabel" htmlFor="wme-file-audio" onClick={() => { pendingRef.current = { mode: 'replace', itemId: selected.id } }}>🎵 音声ファイル（BGM）を読み込む</label>
                  <label>名前<input type="text" value={selected.name} onChange={(e) => patchItem(selected.id, { name: e.target.value })} /></label>
                  <label>音量（0〜1）<NumField min={0} max={1} step={0.05} value={selected.volume} onCommit={(n) => patchItem(selected.id, { volume: n })} /></label>
                  <label>フェードイン（秒）<NumField min={0} step={0.1} value={selected.fadeIn ?? 0} onCommit={(n) => patchItem(selected.id, { fadeIn: n })} /></label>
                  <label>フェードアウト（秒）<NumField min={0} step={0.1} value={selected.fadeOut ?? 0} onCommit={(n) => patchItem(selected.id, { fadeOut: n })} /></label>
                  <label className="wme-check"><input type="checkbox" checked={selected.loop} onChange={(e) => patchItem(selected.id, { loop: e.target.checked })} /> ループ再生</label>
                </>
              )}
              {(selected.kind === 'camera' || selected.kind === 'group') && (
                <>
                  <p className="hint">{selected.kind === 'camera'
                    ? 'カメラ制御：このアイテムがある時間帯、自分のレイヤーより下（番号が大きい側）のレイヤー全体にカメラが効きます。'
                    : 'グループ制御：このアイテムがある時間帯、自分のレイヤーより下（番号が大きい側）のレイヤー全体をまとめて動かします。'}</p>
                  {!hasKfs && (
                    <>
                      <label>{selected.kind === 'camera' ? '注視点X（0〜1）' : '中心X（0〜1）'}<NumField min={0} max={1} step={0.05} value={selected.x} onCommit={(n) => patchItem(selected.id, { x: n })} /></label>
                      <label>{selected.kind === 'camera' ? '注視点Y（0〜1）' : '中心Y（0〜1）'}<NumField min={0} max={1} step={0.05} value={selected.y} onCommit={(n) => patchItem(selected.id, { y: n })} /></label>
                      <label>{selected.kind === 'camera' ? '拡大率' : '大きさ'}<NumField min={0.1} max={4} step={0.05} value={selected.scale} onCommit={(n) => patchItem(selected.id, { scale: n })} /></label>
                      <label>Z（奥行きズーム）<NumField min={-0.9} max={3} step={0.1} value={selected.z ?? 0} onCommit={(n) => patchItem(selected.id, { z: n })} /></label>
                      <label>回転（度）<NumField step={5} value={selected.rot ?? 0} onCommit={(n) => patchItem(selected.id, { rot: n })} /></label>
                      {selected.kind === 'group' && (
                        <label>不透明度<NumField min={0} max={1} step={0.1} value={selected.opacity} onCommit={(n) => patchItem(selected.id, { opacity: n })} /></label>
                      )}
                    </>
                  )}
                  {hasKfs && <p className="hint">キーフレーム使用中：アニメーションは下のキー編集で変更します。</p>}
                  {kfEditorNode}
                </>
              )}
              {selected.kind === 'text' && (
                <>
                  {!hasKfs && (
                    <>
                      <label>X（0〜1）<NumField min={0} max={1} step={0.05} value={selected.x} onCommit={(n) => patchItem(selected.id, { x: n })} /></label>
                      <label>Y（0〜1）<NumField min={0} max={1} step={0.05} value={selected.y} onCommit={(n) => patchItem(selected.id, { y: n })} /></label>
                      <label>大きさ<NumField min={0.2} max={4} step={0.1} value={selected.scale ?? 1} onCommit={(n) => patchItem(selected.id, { scale: n })} /></label>
                      <label>Z（奥行き）<NumField min={-0.9} max={3} step={0.1} value={selected.z ?? 0} onCommit={(n) => patchItem(selected.id, { z: n })} /></label>
                      <label>回転（度）<NumField step={5} value={selected.rot ?? 0} onCommit={(n) => patchItem(selected.id, { rot: n })} /></label>
                      <label>不透明度<NumField min={0} max={1} step={0.1} value={selected.opacity ?? 1} onCommit={(n) => patchItem(selected.id, { opacity: n })} /></label>
                    </>
                  )}
                  {hasKfs && <p className="hint">キーフレーム使用中：アニメーションは下のキー編集で変更します。</p>}
                  <label>文字サイズ<NumField min={0.02} max={0.3} step={0.005} value={selected.fontSize} onCommit={(n) => patchItem(selected.id, { fontSize: n })} /></label>
                  <label>フォント
                    <select className="select-input" value={selected.font ?? ''} onChange={(e) => patchItem(selected.id, { font: e.target.value })}>{fontOptions}</select>
                  </label>
                  <label>色<input type="color" value={selected.color} onChange={(e) => patchItem(selected.id, { color: e.target.value })} /></label>
                  <label className="button btn wme-filelabel" htmlFor="wme-file-font">🔤 フォントを追加（TTF/OTF）</label>
                  {kfEditorNode}
                </>
              )}
              {(selected.kind === 'chara' || selected.kind === 'image' || selected.kind === 'text') && (
                <>
                  <div className="wme-psd-sec">フェード・文字送り</div>
                  <div className="wme-genrow">
                    <label>フェードイン（秒）<NumField min={0} max={5} step={0.1} value={(selected as YmmCharaItem).fadeIn ?? 0} onCommit={(n) => patchItem(selected.id, { fadeIn: n })} /></label>
                    <label>フェードアウト（秒）<NumField min={0} max={5} step={0.1} value={(selected as YmmCharaItem).fadeOut ?? 0} onCommit={(n) => patchItem(selected.id, { fadeOut: n })} /></label>
                  </div>
                  {selected.kind === 'text' && (
                    <label className="wme-check"><span className="switch"><input type="checkbox" className="switch__input" checked={!!(selected as YmmTextItem).typewriter} onChange={(e) => patchItem(selected.id, { typewriter: e.target.checked })} /><span className="switch__toggle"><span className="switch__handle"><span className="switch__touch"></span></span></span></span> タイプライター（1文字ずつ表示）</label>
                  )}
                </>
              )}
            </>
          ) : (
            <p className="hint">タイムラインのアイテムを選ぶと、ここで編集できます。下の「＋」ボタンでアイテムを追加できます。</p>
          )}
        </div>
      </div>

      <div className="tabbar wme-toolbar wme-addbar">
        {(Object.keys(KIND_LABEL) as YmmItem['kind'][]).map((k) => (
          <button key={k} className="button btn wme-tool" onClick={() => addItem(k)}><span className="wme-tool-ic">{KIND_ICON[k]}</span><span className="wme-tool-lb">{KIND_LABEL[k]}</span></button>
        ))}
        <button className="button btn wme-tool" onClick={openImport}><span className="wme-tool-ic">📄</span><span className="wme-tool-lb">セリフ取込</span></button>
        <span className="wme-addmat"><span className="wme-addmat-lb">素材から追加：</span>
          <label className="button btn wme-filelabel wme-tool" htmlFor="wme-file-psd" onClick={() => { pendingRef.current = { mode: 'add', kind: 'chara' } }}><span className="wme-tool-ic">🎭</span><span className="wme-tool-lb">PSD立ち絵</span></label>
          <label className="button btn wme-filelabel wme-tool" htmlFor="wme-file-img" onClick={() => { pendingRef.current = { mode: 'add', kind: 'chara' } }}><span className="wme-tool-ic">🧍</span><span className="wme-tool-lb">画像立ち絵</span></label>
          <label className="button btn wme-filelabel wme-tool" htmlFor="wme-file-img" onClick={() => { pendingRef.current = { mode: 'add', kind: 'image' } }}><span className="wme-tool-ic">🖼</span><span className="wme-tool-lb">画像</span></label>
          <label className="button btn wme-filelabel wme-tool" htmlFor="wme-file-audio" onClick={() => { pendingRef.current = { mode: 'add', kind: 'audio' } }}><span className="wme-tool-ic">🎵</span><span className="wme-tool-lb">BGM</span></label>
        </span>
        <span className="wme-zoom">ズーム
          <input type="range" className="range" min={24} max={160} value={pxPerSec} onChange={(e) => setPxPerSec(Number(e.target.value))} />
        </span>
        <label className="wme-check wme-snap"><span className="switch"><input type="checkbox" className="switch__input" checked={snap} onChange={(e) => setSnap(e.target.checked)} /><span className="switch__toggle"><span className="switch__handle"><span className="switch__touch"></span></span></span></span> スナップ</label>
      </div>

      <div className="wme-timeline" onClick={() => { if (scrubbedRef.current) { scrubbedRef.current = false; return } setSelectedId(null) }}>
        <div className="wme-ruler" style={{ width: duration * pxPerSec }} onPointerDown={onScrubPointerDown}>
          {ruler.map((s) => (
            <span key={s} className="wme-tick" style={{ left: s * pxPerSec }}>{s}s</span>
          ))}
          <div className="wme-playhead" style={{ left: time * pxPerSec }} />
        </div>
        {Array.from({ length: LAYERS }, (_, li) => LAYERS - 1 - li).map((layer) => (
          <div key={layer} className="wme-track" data-layer={layer} style={{ width: duration * pxPerSec }} onPointerDown={onScrubPointerDown}>
            <span className="wme-track-label">L{layer}<button className="wme-layerbtn" title="レイヤーの表示/非表示" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); toggleLayerHidden(layer) }}>{(project.hiddenLayers ?? []).includes(layer) ? '🙈' : '👁'}</button><button className="wme-layerbtn" title="レイヤーのロック" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); toggleLayerLocked(layer) }}>{(project.lockedLayers ?? []).includes(layer) ? '🔒' : '🔓'}</button></span>
            {project.items.filter((i) => i.layer === layer).map((it) => (
              <div
                key={it.id}
                className={`wme-item${selectedId === it.id ? ' sel' : ''}`}
                style={{ left: it.start * pxPerSec, width: Math.max(18, it.length * pxPerSec), background: (it.kind === 'serif' || it.kind === 'chara') ? (project.charas.find((c) => c.id === it.charId)?.color ?? KIND_COLOR[it.kind]) : KIND_COLOR[it.kind] }}
                onPointerDown={(e) => onItemPointerDown(e, it, 'move')}
                onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setSelectedId(it.id); setItemCtx({ x: e.clientX, y: e.clientY, id: it.id }) }}
                onClick={(e) => e.stopPropagation()}
              >
                {it.kind === 'audio' && <WavePeaks assetKey={it.assetKey} />}
                <span className="wme-item-label" style={(it.kind === 'serif' || it.kind === 'chara') ? { color: textOnColor(project.charas.find((c) => c.id === it.charId)?.color ?? '#888888') } : undefined}>{it.kind === 'serif' || it.kind === 'text' ? it.text : it.kind === 'audio' ? it.name : KIND_LABEL[it.kind]}</span>
                <span className="wme-item-resize" onPointerDown={(e) => onItemPointerDown(e, it, 'resize')} />
                {(it as YmmCharaItem).keyframes?.map((k) => (
                  <span key={k.t} className="wmea-kfmark" style={{ left: k.t * pxPerSec }} title={`キー ${k.t}秒（ドラッグで移動）`} onPointerDown={(e) => onKfMarkerDown(e, it, k.t)} />
                ))}
              </div>
            ))}
            <div className="wme-playhead" style={{ left: time * pxPerSec }} />
          </div>
        ))}
      </div>
      {charaModalOpen && (
        <div className="wme-modal-backdrop" onClick={() => setCharaModalOpen(false)}>
          <div className="wme-modal" onClick={(e) => e.stopPropagation()}>
            <div className="wme-modal-head">
              <span>キャラクター設定</span>
              <button className="button btn" onClick={() => setCharaModalOpen(false)}>✕ 閉じる</button>
            </div>
            <div className="wme-modal-body">
              <div className="wme-genrow">
                <select className="select-input" value={editDef?.id ?? ''} onChange={(e) => setCharaEditId(e.target.value)}>
                  {project.charas.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                <button className="button btn" onClick={addCharaDef}>＋ 新規</button>
                <button className="button btn" disabled={!editDef} onClick={dupCharaDef}>複製</button>
                <button className="button btn" disabled={!editDef || project.charas.length <= 1} onClick={delCharaDef}>削除</button>
              </div>
              {editDef && (
                <>
                  <div className="wme-genrow">
                    <label>名前 <input type="text" value={editDef.name} onChange={(e) => patchCharaDef(editDef.id, { name: e.target.value })} /></label>
                    <label>色 <input type="color" value={editDef.color} onChange={(e) => patchCharaDef(editDef.id, { color: e.target.value })} /></label>
                  </div>
                  <p className="hint">タイムラインのセリフは、このキャラ色で表示されます。表情・口パクの割り当ては、立ち絵アイテムの「PSD設定」からキャラごとに設定します。</p>
                </>
              )}
              <div className="wme-modal-closebar">
                <span>キャラクター設定</span>
                <button className="button btn" onClick={() => setCharaModalOpen(false)}>✕ 閉じる</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {itemCtx && (() => { const it = project.items.find((i) => i.id === itemCtx.id); if (!it) return null; return (
        <div className="wme-itemctx" style={{ left: Math.min(itemCtx.x, window.innerWidth - 190), top: Math.min(itemCtx.y, window.innerHeight - 200) }}>
          <ul className="list wme-ctxlist">
            <li className="list-item list-item--tappable"><button className="wme-ctxbtn" onClick={() => { splitItem(it); setItemCtx(null) }}>✂ 再生位置で分割</button></li>
            <li className="list-item list-item--tappable"><button className="wme-ctxbtn" onClick={() => { duplicateItem(it); setItemCtx(null) }}>📄 複製</button></li>
            <li className="list-item list-item--tappable"><button className="wme-ctxbtn" onClick={() => { clipboardRef.current = JSON.parse(JSON.stringify(it)) as YmmItem; setItemCtx(null); setStatusMsg('コピーしました') }}>📋 コピー</button></li>
            <li className="list-item list-item--tappable"><button className="wme-ctxbtn" onClick={() => { pasteItem(); setItemCtx(null) }}>📥 貼り付け（再生位置へ）</button></li>
            <li className="list-item list-item--tappable"><button className="wme-ctxbtn" onClick={() => { deleteItem(it.id); setItemCtx(null) }}>🗑 削除</button></li>
          </ul>
        </div>
      ) })()}

      {helpOpen && (
        <div className="wme-modal-backdrop" onClick={() => setHelpOpen(false)}>
          <div className="wme-modal" role="dialog" aria-modal="true" aria-label="使い方" onClick={(e) => e.stopPropagation()}>
            <div className="wme-modal-head">
              <span>使い方・ショートカット</span>
              <button className="button btn" onClick={() => setHelpOpen(false)}>✕ 閉じる</button>
            </div>
            <div className="wme-modal-body">
              <div className="wme-psd-sec">基本の流れ</div>
              <p className="hint">1. 下のバーからアイテム（テキスト・立ち絵・画像・音声など）を追加します。ファイルのドラッグ＆ドロップでも追加できます。<br />2. タイムラインでアイテムをドラッグして並べ、右端を引っ張ると長さを変えられます。<br />3. アイテムを選ぶと、右のパネル（スマホでは下）で位置・大きさ・色などを調整できます。<br />4. 「＋中間点を追加」でキーフレームを打ち、◆をドラッグすると動きが作れます。動き方はキーごとにイージング（ベジェ曲線も可）を選べます。<br />5. できたら「MP4書き出し」で動画にします。プロジェクトはこの端末に自動保存されます。</p>
              <div className="wme-psd-sec">Animatorの機能</div>
              <p className="hint">・ベジェ曲線：キーのイージングで「ベジェ曲線」を選ぶと、カーブを直接描いて動きを調整できます。<br />・映像エフェクト：影・グロー・縁取り・ぼかし・色調補正・色反転・振動をアイテムごとに重ねられます。<br />・カメラ制御／グループ制御：そのアイテムより下のレイヤー全体をまとめて動かせます。<br />・フェード／タイプライター：プロパティの「フェード・文字送り」から設定できます。<br />・描画エンジン：メニューバーの「描画」で従来版／WebGL／WebGPU（試験的）を切り替えられます。WebGL・WebGPUでは色調補正や色反転をGPUで処理します。使えない端末では自動で従来版になります。<br />・出力エンジン：「出力」でFFmpegも選べます（90秒までの動画向け。初回のみ約30MBの読み込みが必要です）。</p>
              <div className="wme-psd-sec">ショートカット（PC）</div>
              <p className="hint">Space：再生／停止　←→：コマ送り（Shiftで1秒）　Home／End：先頭／末尾<br />Ctrl+Z／Ctrl+Shift+Z：元に戻す／やり直し　Ctrl+D：複製　Ctrl+C／Ctrl+V：コピー／貼り付け　Delete：削除</p>
              <div className="wme-psd-sec">注意</div>
              <p className="hint">この単独版は音声合成（AquesTalk）を搭載していません。セリフは字幕として表示されます。データはこの端末のブラウザ内に保存され、外部に送信されません。</p>
              <button className="button btn accent wme-closebtn-bottom" onClick={() => setHelpOpen(false)}>閉じる</button>
            </div>
          </div>
        </div>
      )}

      {importOpen && (
        <div className="wme-modal-backdrop" onClick={() => setImportOpen(false)}>
          <div className="wme-modal" onClick={(e) => e.stopPropagation()}>
            <div className="wme-modal-head">
              <span>セリフを取り込む</span>
              <button className="button btn" onClick={() => setImportOpen(false)}>✕ 閉じる</button>
            </div>
            <div className="wme-modal-body">
              <p className="hint">CSV／テキストファイルから、セリフを再生ヘッドの位置から順に自動配置します。キャラ名が一致すればそのキャラに、無ければ新しいキャラを作ります。長さは文字数からの目安で並べるので、空白や重なりはできません（長さは後からタイムラインで調整できます）。</p>
              <div className="wme-psd-sec">CSVファイルから</div>
              <div className="wme-genrow">
                <button className="button btn" onClick={() => csvInputRef.current?.click()}>📄 CSV／テキストファイルを選ぶ</button>
                <span className="hint">形式：1行ごとに「キャラ名,セリフ」（キャラ名は省略可）</span>
              </div>
              <input ref={csvInputRef} type="file" accept=".csv,.txt" style={{ display: 'none' }} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void f.text().then((t) => importCsvText(t, 'CSV')) }} />
              <div className="wme-modal-closebar">
                <span>セリフを取り込む</span>
                <button className="button btn" onClick={() => setImportOpen(false)}>✕ 閉じる</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {psdModalOpen && selected?.kind === 'chara' && selected.isPsd && selectedPsd && selectedCharaDef && (
        <div className="wme-modal-backdrop" onClick={() => setPsdModalOpen(false)}>
          <div className="wme-modal" onClick={(e) => e.stopPropagation()}>
            <div className="wme-modal-head">
              <span>PSDレイヤー設定（{selectedPsd.layers.length}枚）</span>
              <button className="button btn" onClick={() => setPsdModalOpen(false)}>✕ 閉じる</button>
            </div>
            <div className="wme-modal-body">
                          <div className="wme-modal-closebar">
                            <span>PSDレイヤー設定</span>
                            <button className="button btn" onClick={() => setPsdModalOpen(false)}>✕ 閉じる</button>
                          </div>
                          <div className="wme-psd-sec">キャラ設定・管理</div>
                          <div className="wme-genrow">
                            <select className="select-input" value={selectedCharaDef.id} onChange={(e) => patchItem(selected.id, { charId: e.target.value })}>
                              {project.charas.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                            </select>
                            <button className="button btn" onClick={() => {
                              const palette = ['#e5484d', '#f5a524', '#3e9b4f', '#4361ee', '#9b5de5', '#ef476f', '#118ab2', '#6c757d']
                              const nc = { id: ymmUid(), name: '新しいキャラ', voiceId: 'f1', speed: 100, pitch: 100, intonation: 100, color: palette[project.charas.length % palette.length], expressions: { '通常': [] as string[] } }
                              setProject((p) => ({ ...p, charas: [...p.charas, nc], updatedAt: Date.now() }))
                              patchItem(selected.id, { charId: nc.id })
                            }}>＋ 新規キャラ</button>
                            <button className="button btn" onClick={() => {
                              const s = selectedCharaDef
                              const nc = { ...s, id: ymmUid(), name: `${s.name} のコピー`, expressions: s.expressions ? Object.fromEntries(Object.entries(s.expressions).map(([k, v]) => [k, [...v]])) : undefined, mouthOpen: s.mouthOpen ? [...s.mouthOpen] : undefined, mouthClosed: s.mouthClosed ? [...s.mouthClosed] : undefined }
                              setProject((p) => ({ ...p, charas: [...p.charas, nc], updatedAt: Date.now() }))
                              patchItem(selected.id, { charId: nc.id })
                            }}>複製</button>
                            <button className="button btn" disabled={project.charas.length <= 1} onClick={() => {
                              const rest = project.charas.filter((c) => c.id !== selectedCharaDef.id)
                              if (rest.length === 0) return
                              const fallbackId = rest[0].id
                              setProject((p) => ({
                                ...p,
                                charas: p.charas.filter((c) => c.id !== selectedCharaDef.id),
                                items: p.items.map((it) => ('charId' in it && it.charId === selectedCharaDef.id) ? { ...it, charId: fallbackId } : it),
                                updatedAt: Date.now(),
                              }))
                            }}>削除</button>
                          </div>
                          <div className="wme-genrow">
                            <label>名前 <input type="text" value={selectedCharaDef.name} onChange={(e) => patchCharaDef(selectedCharaDef.id, { name: e.target.value })} /></label>
                            <label>色 <input type="color" value={selectedCharaDef.color} onChange={(e) => patchCharaDef(selectedCharaDef.id, { color: e.target.value })} /></label>
                          </div>
                          <p className="hint">キャラを切り替えると、この立ち絵に割り当てるキャラが変わります。表情・口パクの割り当てはキャラごとに保存されます。</p>
                          {psdDiag && <p className="hint">診断：PSD {psdDiag.docW}×{psdDiag.docH} / 画像ありレイヤー {psdDiag.withCanvas}/{psdDiag.layers}枚 / 合成の不透明度 {psdDiag.pct}%{psdDiag.fallback ? ' / ⚠レイヤー合成がこの環境で効いていないため合成済み画像で代用表示中（レイヤーの表示切替は反映されません）' : ''}</p>}
                          <button className="button btn" onClick={() => { clearPsdCaches(); setAssetTick((v) => v + 1); setStatusMsg('PSDの表示を再生成しました') }}>🔄 表示を再生成</button>
                          <div className="wme-psd-sec">レイヤー設定（1行で全部の割り当て）</div>
                          <div className="wme-genrow">
                            <span>表情プリセット：</span>
                            <select className="select-input" value={exprEdit} onChange={(e) => setExprEdit(e.target.value)}>
                              {Object.keys(selectedCharaDef.expressions ?? { '通常': [] }).map((n) => <option key={n} value={n}>{n}</option>)}
                            </select>
                            <input type="text" placeholder="新しい表情名" value={newExprName} onChange={(e) => setNewExprName(e.target.value)} />
                            <button className="button btn" onClick={() => {
                              const name = newExprName.trim()
                              if (!name) return
                              patchCharaDef(selectedCharaDef.id, { expressions: { ...(selectedCharaDef.expressions ?? {}), [name]: [] } })
                              setExprEdit(name); setNewExprName('')
                            }}>追加</button>
                          </div>
                          <div className="wme-genrow">
                            <button className="button btn" onClick={() => patchItem(selected.id, { baseLayers: selectedPsd.layers.map((l) => l.name) })}>土台を全て表示</button>
                            <button className="button btn" onClick={() => patchItem(selected.id, { baseLayers: [] })}>土台を全て隠す</button>
                            {selected.baseLayers && <button className="button btn" onClick={() => patchItem(selected.id, { baseLayers: undefined })}>ファイルの初期表示に戻す</button>}
                          </div>
                          <div className="wme-layerlist wme-layerlist-tall">
                            <div className="wme-layerrow wme-layerhead">
                              <span className="wme-thumb-spacer" />
                              <span className="wme-layername">レイヤー</span>
                              <span className="wme-colh">表示</span>
                              <span className="wme-colh">口開</span>
                              <span className="wme-colh">口閉</span>
                              <span className="wme-colh">表情</span>
                            </div>
                            {[...selectedPsd.layers].reverse().map((l) => {
                              const baseSet = new Set(selected.baseLayers ?? selectedPsd.layers.filter((x) => x.visible).map((x) => x.name))
                              return (
                                <div key={l.name} className="wme-layerrow">
                                  {psdThumbs.get(l.name)
                                    ? <img className="wme-thumb" src={psdThumbs.get(l.name)} alt="" />
                                    : <span className="wme-thumb wme-thumb-none">なし</span>}
                                  <span className="wme-layername">{l.name}</span>
                                  <input type="checkbox" className="wme-colcb" title="初期表示（土台）" checked={baseSet.has(l.name)} onChange={() => {
                                    const next = new Set(baseSet)
                                    if (next.has(l.name)) next.delete(l.name); else next.add(l.name)
                                    patchItem(selected.id, { baseLayers: [...next] })
                                  }} />
                                  <input type="checkbox" className="wme-colcb" title="口パク：開" checked={(selectedCharaDef.mouthOpen ?? []).includes(l.name)} onChange={() => patchCharaDef(selectedCharaDef.id, { mouthOpen: toggleLayer(selectedCharaDef.mouthOpen, l.name) })} />
                                  <input type="checkbox" className="wme-colcb" title="口パク：閉" checked={(selectedCharaDef.mouthClosed ?? []).includes(l.name)} onChange={() => patchCharaDef(selectedCharaDef.id, { mouthClosed: toggleLayer(selectedCharaDef.mouthClosed, l.name) })} />
                                  <input type="checkbox" className="wme-colcb" title={`表情「${exprEdit}」で表示`} checked={(selectedCharaDef.expressions?.[exprEdit] ?? []).includes(l.name)} onChange={() => patchCharaDef(selectedCharaDef.id, {
                                    expressions: { ...(selectedCharaDef.expressions ?? {}), [exprEdit]: toggleLayer(selectedCharaDef.expressions?.[exprEdit], l.name) },
                                  })} />
                                </div>
                              )
                            })}
                          </div>
                          <p className="hint">「表示」＝土台（初期表示、未設定ならファイルの表示状態）。「表情」は編集中のプリセット（{exprEdit}）へ追加で重ねるレイヤー、「口開／口閉」はセリフ中だけ差し替える口パク用です。</p>
                          <button className="button btn wme-closebtn-bottom" onClick={() => setPsdModalOpen(false)}>✕ 閉じる</button>
                        
            </div>
          </div>
        </div>
      )}
      <input id="wme-file-psd" type="file" hidden
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void onFileChosen(f) }} />
      <input id="wme-file-img" type="file" hidden
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void onFileChosen(f) }} />
      <input id="wme-file-audio" type="file" hidden
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void onFileChosen(f) }} />
      <input id="wme-file-font" type="file" hidden
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void onFontFile(f) }} />
      <input id="wme-file-variants" type="file" multiple hidden
        onChange={(e) => { const fs = e.target.files; e.target.value = ''; if (fs && fs.length > 0) void onVariantFiles(fs) }} />
      <p className="hint wme-foot-hint">WME-Animator：ベジェ曲線・中間点・カメラ制御・映像エフェクトで作る、モーショングラフィックス特化の動画編集アプリ（立ち絵PSD＋口パク・字幕・BGM・MP4書き出し）。音声合成は搭載していません。プロジェクトはこの端末に自動保存されます。</p>
    </div>
  )
}
