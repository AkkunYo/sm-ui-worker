import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import path from 'path'
import { readFileSync } from 'node:fs'

const installerPath = new URL('../scripts/install.sh', import.meta.url)
const installer = {
  name: 'node-installer',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'install.sh', source: readFileSync(installerPath) })
  },
  configureServer(server) {
    server.middlewares.use('/install.sh', (_req, res) => {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.end(readFileSync(installerPath))
    })
  }
}

export default defineConfig({
  plugins: [vue(), installer],
  base: '/',
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src')
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true
  }
})
