import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// GitHub Pages（プロジェクトページ /WebX-Movie-Editor/）で配信し、
// ビルド成果物は docs/ に出力する（WebX本体と同じ運用）
export default defineConfig({
  plugins: [react()],
  base: '/WebX-Movie-Editor/',
  build: { outDir: 'docs', emptyOutDir: true },
})
