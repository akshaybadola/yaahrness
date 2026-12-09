/**
 * Vite config: builds the web UI (plugins/ui-web/web) and mounts the kernel's HTTP API at /api for
 * both `vite` (dev) and `vite preview`.
 *
 * Example:
 *   npm run dev       # UI with hot reload at http://localhost:5173, API at /api
 *   npm run build     # writes dist/ (served by `npm start` through the ui-web plugin)
 */
import { defineConfig } from 'vite'
import type { Connect, Plugin, PreviewServer, ViteDevServer } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'
import { createHost } from './kernel/host.ts'
import type { Host } from './kernel/host.ts'

/** Vite plugin that starts the kernel (through the host, so it can restart) and mounts its API at /api. */
const kernelApi = (): Plugin => {
  let ready: Promise<Host> | null = null
  /** Start the kernel on first use (dev or preview server only: `vite build` must not boot it). */
  const start = () => {
    ready ||= createHost({ root: process.cwd() })
    return ready
  }
  /** Print the one-time login link once the server listens (the API never hands out the token). */
  const announce = (s: ViteDevServer | PreviewServer) =>
    s.httpServer?.once('listening', async () => {
      const h = await start()
      const a = s.httpServer?.address()
      const port = typeof a === 'object' && a ? a.port : 5173
      const url = h.listening(`http://localhost:${port}`)
      setTimeout(() => console.log(`\n  harness login (one-time link): ${url}\n`), 50)
    })
  /** Wait for the kernel to be ready, then let it handle the request. */
  const mw: Connect.NextHandleFunction = async (req, res, next) => {
    const h = await start()
    return h.handler(req, res, next)
  }
  return {
    name: 'harness-kernel',
    /** Dev server: mount the API. */
    configureServer(s) {
      start()
      announce(s)
      s.middlewares.use('/api', mw)
    },
    /** Preview server: mount the API. */
    configurePreviewServer(s) {
      start()
      announce(s)
      s.middlewares.use('/api', mw)
    },
  }
}

export default defineConfig({
  root: path.resolve('plugins/ui-web/web'),
  build: { outDir: path.resolve('dist'), emptyOutDir: true },
  plugins: [react(), kernelApi()],
})
