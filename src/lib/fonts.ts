/* カスタムフォント（TTF/OTF/WOFF）管理：FontFace で登録し、IndexedDB に実体を保存する */
import { createStore, get as idbGet, set as idbSet } from 'idb-keyval'

const fontStore = createStore('wme-sa-assets', 'kv')
const LS_KEY = 'wme-sa-fonts'

export interface CustomFont {
  id: string // FontFace の family 名は `wme-font-<id>`
  name: string // 表示名（ファイル名から）
  key: string // IndexedDB の保存キー
}

export function fontFamilyOf(id: string | undefined | null): string {
  if (!id) return 'sans-serif'
  if (id === 'serif') return 'serif'
  return `"wme-font-${id}", sans-serif`
}

export function loadFontRegistry(): CustomFont[] {
  try {
    const v = JSON.parse(localStorage.getItem(LS_KEY) ?? '[]') as CustomFont[]
    return Array.isArray(v) ? v.filter((f) => f && typeof f.id === 'string') : []
  } catch { return [] }
}

function saveFontRegistry(list: CustomFont[]) {
  try { localStorage.setItem(LS_KEY, JSON.stringify(list)) } catch { /* ignore */ }
}

const registered = new Set<string>()

export async function registerFontData(id: string, data: ArrayBuffer): Promise<boolean> {
  if (registered.has(id)) return true
  try {
    const face = new FontFace(`wme-font-${id}`, data)
    await face.load()
    document.fonts.add(face)
    registered.add(id)
    return true
  } catch { return false }
}

/** 登録済みフォントを全部 FontFace へ読み込む（アプリ起動時） */
export async function loadAllCustomFonts(): Promise<void> {
  for (const f of loadFontRegistry()) {
    try {
      const data = await idbGet(f.key, fontStore) as ArrayBuffer | undefined
      if (data) await registerFontData(f.id, data.slice(0))
    } catch { /* ignore */ }
  }
}

/** フォントファイルを追加して登録する。成功したら CustomFont を返す */
export async function addCustomFont(file: File): Promise<CustomFont | null> {
  const id = Math.random().toString(36).slice(2, 10)
  const key = `font_${id}`
  const buf = await file.arrayBuffer()
  const ok = await registerFontData(id, buf.slice(0))
  if (!ok) return null
  await idbSet(key, buf, fontStore)
  const font: CustomFont = { id, name: file.name.replace(/\.(ttf|otf|woff2?)$/i, ''), key }
  saveFontRegistry([...loadFontRegistry(), font])
  return font
}
