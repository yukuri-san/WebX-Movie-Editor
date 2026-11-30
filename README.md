# WebX Movie Editor (WME) — スタンドアロン版

YMM4再現を目指すブラウザ動画編集アプリ **WME** の単体版です。
WebX（UniversalOffice）のストアアプリとして開発中のベータ版と同機能を、単独のWebアプリとして配置しています。

## 特徴

- タイムライン編集（セリフ／立ち絵／画像／テキスト／音声の6レイヤー）
- AquesTalk によるセリフ音声生成（エンジンは WebX の CDN から読み込みます）
- PSD立ち絵（PSDTool方式のレイヤー割り当て・表情プリセット・口パク）
- キャラごとの設定作成・編集・管理
- MP4書き出し（WebCodecs + mp4-muxer、音声が入らない環境では実時間キャプチャ方式へ自動切替）
- **プレビューの別ウィンドウ化**：ツールバーの「🗔 プレビューを別ウィンドウに」で、プレビュー＋再生コントロールを独立ウィンドウに分離できます（マルチディスプレイや広い作業領域向け）。ウィンドウを閉じると自動で元の位置に戻ります。
- プロジェクトと素材はブラウザ内（localStorage / IndexedDB）に保存され、外部に送信されません

## 開発

```sh
npm install
npm run dev      # 開発サーバ
npm run build    # docs/ へビルド（GitHub Pages 配信用）
```

## 公開（GitHub Pages）

リポジトリの Settings → Pages で「Deploy from a branch / main / /docs」を選ぶと、
`https://yukuri-san.github.io/WebX-Movie-Editor/` で公開されます。

## クレジット

音声合成には AquesTalk を使用しています（「Aquestalkのプログラムを使用しています」）。
© 株式会社アクエスト
