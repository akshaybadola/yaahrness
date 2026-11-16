import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'
import { createKernel } from './kernel/index.js'

// The kernel's HTTP API is mounted at /api for both `vite` (dev) and `vite preview`.
// The web UI is the ui-web plugin: its sources live in plugins/ui-web/web.
const kernelApi = () => {
  let kernel
  const ready = createKernel({ root: process.cwd() }).then((k) => (kernel = k))
  const mw = async (req, res, next) => { await ready; return kernel.handler(req, res, next) }
  return {
    name: 'harness-kernel',
    configureServer(s) { s.middlewares.use('/api', mw) },
    configurePreviewServer(s) { s.middlewares.use('/api', mw) },
  }
}

export default defineConfig({
  root: path.resolve('plugins/ui-web/web'),
  build: { outDir: path.resolve('dist'), emptyOutDir: true },
  plugins: [react(), kernelApi()],
})
