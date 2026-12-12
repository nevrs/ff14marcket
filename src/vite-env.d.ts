/// <reference types="vite/client" />

// vite.config.ts の define で埋め込む。ビルド時刻（ISO 文字列）と短縮コミット
declare const __BUILD_TIME__: string
declare const __COMMIT__: string
