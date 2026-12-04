// FFmpeg 出力エンジン用のローダー。ffmpeg.wasm 本体（約30MB）は CDN から動的に読み込む。
// アプリ本体には同梱しない（初回の FFmpeg 書き出し時のみダウンロードされる）。

/* eslint-disable @typescript-eslint/no-explicit-any */

const FFMPEG_ESM = 'https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.15/+esm'
const CORE_BASE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm'
const WORKER_URL = 'https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.15/dist/esm/worker.js'

let ffPromise: Promise<any> | null = null
let ffInstance: any = null

async function toBlobURL(url: string, mime: string): Promise<string> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`FFmpegの読み込みに失敗しました（${res.status}）`)
  const buf = await res.arrayBuffer()
  return URL.createObjectURL(new Blob([buf], { type: mime }))
}

export function loadFfmpeg(): Promise<any> {
  if (!ffPromise) {
    ffPromise = (async () => {
      const mod = await import(/* @vite-ignore */ FFMPEG_ESM)
      const ff = new mod.FFmpeg()
      const [coreURL, wasmURL, classWorkerURL] = await Promise.all([
        toBlobURL(`${CORE_BASE}/ffmpeg-core.js`, 'text/javascript'),
        toBlobURL(`${CORE_BASE}/ffmpeg-core.wasm`, 'application/wasm'),
        toBlobURL(WORKER_URL, 'text/javascript'),
      ])
      await ff.load({ coreURL, wasmURL, classWorkerURL })
      ffInstance = ff
      return ff
    })().catch((e) => {
      ffPromise = null
      ffInstance = null
      throw e
    })
  }
  return ffPromise
}

export function ffmpegInstance(): any {
  return ffInstance
}

export function resetFfmpeg(): void {
  try { ffInstance?.terminate() } catch { /* ignore */ }
  ffPromise = null
  ffInstance = null
}

/** AudioBuffer を 16bit PCM の WAV バイト列にする */
export function encodeWav(buffer: AudioBuffer): Uint8Array {
  const numCh = Math.min(2, buffer.numberOfChannels)
  const sr = buffer.sampleRate
  const len = buffer.length
  const bytes = 44 + len * numCh * 2
  const out = new ArrayBuffer(bytes)
  const dv = new DataView(out)
  const writeStr = (off: number, s: string) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)) }
  writeStr(0, 'RIFF')
  dv.setUint32(4, bytes - 8, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  dv.setUint32(16, 16, true)
  dv.setUint16(20, 1, true)
  dv.setUint16(22, numCh, true)
  dv.setUint32(24, sr, true)
  dv.setUint32(28, sr * numCh * 2, true)
  dv.setUint16(32, numCh * 2, true)
  dv.setUint16(34, 16, true)
  writeStr(36, 'data')
  dv.setUint32(40, len * numCh * 2, true)
  const chans: Float32Array[] = []
  for (let c = 0; c < numCh; c++) chans.push(buffer.getChannelData(c))
  let off = 44
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      const v = Math.max(-1, Math.min(1, chans[c][i]))
      dv.setInt16(off, Math.round(v * 32767), true)
      off += 2
    }
  }
  return new Uint8Array(out)
}
