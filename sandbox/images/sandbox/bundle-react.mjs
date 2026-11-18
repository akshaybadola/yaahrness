/**
 * Bundles a React component (default export, or named `App`) into one self-contained HTML file.
 *
 * Example:
 *   node bundle-react.mjs App.tsx preview.html     # then open preview.html
 */
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'

const [, , entry, out] = process.argv
const entryAbs = path.resolve(entry)

const harness = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import * as Mod from ${JSON.stringify(entryAbs)}
const Component = Mod.default || Mod.App
const el = document.getElementById('root')
if (!Component) el.textContent = 'No default export (or named export "App") found in your module.'
else createRoot(el).render(React.createElement(Component))
`

try {
  const result = await build({
    stdin: {
      contents: harness,
      resolveDir: path.dirname(entryAbs),
      loader: 'tsx',
      sourcefile: 'harness.tsx',
    },
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    minify: true,
    target: 'es2020',
    define: { 'process.env.NODE_ENV': '"production"' },
    nodePaths: ['/node_modules'], // where the image installs react / react-dom
    logLevel: 'error', // prints formatted errors to stderr
  })
  const js = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,sans-serif;margin:16px}</style></head><body><div id="root"></div>
<script>addEventListener('error',function(e){var p=document.createElement('pre');p.style.cssText='color:#c00;white-space:pre-wrap';p.textContent=String(e.message);document.body.appendChild(p)})</script>
<script>${js}</script></body></html>`
  fs.writeFileSync(out, html)
  console.log(
    `Bundled ${path.basename(entry)} -> ${path.basename(out)} (${(html.length / 1024).toFixed(0)} KB)`,
  )
} catch {
  process.exit(1) // esbuild already printed the errors
}
