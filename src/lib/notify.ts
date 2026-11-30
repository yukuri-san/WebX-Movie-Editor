// スタンドアロン版の通知（WebX版 notifyOs と同じ呼び出し口。簡易トースト表示）
export function notifyOs(text: string, _app?: string): void {
  try {
    const el = document.createElement('div')
    el.className = 'wme-toast'
    el.textContent = text
    document.body.appendChild(el)
    window.setTimeout(() => el.remove(), 3200)
  } catch { /* ignore */ }
}
