import { Component, type ReactNode } from 'react'
import Wme from './components/Wme'

// 落ちても真っ白にしないための最小限のエラーバウンダリ
class ErrorBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state: { error: string | null } = { error: null }
  static getDerivedStateFromError(e: unknown): { error: string } {
    return { error: e instanceof Error ? e.message : String(e) }
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24 }}>
          <h2>エラーが発生しました</h2>
          <p>{this.state.error}</p>
          <p>プロジェクトは自動保存されています。再読み込みしても編集中の内容は消えません。</p>
          <button onClick={() => location.reload()}>再読み込み</button>
        </div>
      )
    }
    return this.props.children
  }
}

export default function App() {
  return (
    <div className="sa-shell">
      <header className="sa-header">
        <b>WME</b>
        <span>WebX Movie Editor（スタンドアロン版）</span>
        <span style={{ flex: 1 }} />
        <a href="https://yukuri-san.github.io/UniversalOffice/" target="_blank" rel="noreferrer">WebX を開く</a>
      </header>
      <div className="sa-main">
        <ErrorBoundary>
          <Wme />
        </ErrorBoundary>
      </div>
    </div>
  )
}
