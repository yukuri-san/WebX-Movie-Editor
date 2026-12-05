// GIF 書き出し用ローダー。gif.js 本体とワーカーは CDN から動的に読み込む。
// ワーカーは同一オリジン制限があるため、スクリプトを取得して Blob URL 化して渡す。

/* eslint-disable @typescript-eslint/no-explicit-any */

const GIF_ESM = 'https://cdn.jsdelivr.net/npm/gif.js@0.2.0/+esm'
const GIF_WORKER = 'https://cdn.jsdelivr.net/npm/gif.js@0.2.0/dist/gif.worker.js'

let gifCtorPromise: Promise<any> | null = null
let workerUrlPromise: Promise<string> | null = null

export function loadGifCtor(): Promise<any> {
  if (!gifCtorPromise) {
    gifCtorPromise = (async () => {
      const mod = await import(/* @vite-ignore */ GIF_ESM)
      const ctor = (mod as any).default ?? (mod as any).GIF ?? (window as any).GIF
      if (!ctor) throw new Error('GIFライブラリの読み込みに失敗しました')
      return ctor
    })().catch((e) => { gifCtorPromise = null; throw e })
  }
  return gifCtorPromise
}

export function loadGifWorkerUrl(): Promise<string> {
  if (!workerUrlPromise) {
    workerUrlPromise = (async () => {
      const res = await fetch(GIF_WORKER)
      if (!res.ok) throw new Error(`GIFワーカーの読み込みに失敗しました（${res.status}）`)
      const buf = await res.arrayBuffer()
      return URL.createObjectURL(new Blob([buf], { type: 'text/javascript' }))
    })().catch((e) => { workerUrlPromise = null; throw e })
  }
  return workerUrlPromise
}
