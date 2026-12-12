import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { execSync } from 'node:child_process'

// フッタに出すビルドの素性。**手で書く版数は当てにならない**（実際 package.json が 0.1.0 の
// ままフッタだけ v0.4.0 になっていた）ので、ビルド時に埋め込んで「今見ている画面がいつの
// ビルドか」を目視できるようにする。
//
// コミットは Vercel が環境変数で渡してくる。ローカルでは git から取り、それも無ければ 'local'。
// git が無い環境でビルドが落ちないよう、失敗しても握りつぶす
function commit(): string {
  if (process.env.VERCEL_GIT_COMMIT_SHA) return process.env.VERCEL_GIT_COMMIT_SHA.slice(0, 7)
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim()
  } catch {
    return 'local'
  }
}

export default defineConfig({
  plugins: [react()],
  base: '/',
  // Saddlebag は CORS を開けていないので、同一オリジンに見せかけて転送する。
  // **本番は vercel.json の rewrite が同じことをしている。片方だけ直さないこと**
  server: {
    proxy: {
      '/api/marketshare': {
        target: 'https://api.saddlebagexchange.com',
        changeOrigin: true,
        rewrite: () => '/api/ffxivmarketshare',
      },
    },
  },
  define: {
    // ISO のまま渡して表示側で toLocaleString する。ビルドは Vercel（UTC）で走るので、
    // ここで整形すると見る人の時刻とずれる
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    __COMMIT__: JSON.stringify(commit()),
  },
})
