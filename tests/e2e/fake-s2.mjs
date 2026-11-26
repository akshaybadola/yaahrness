/**
 * Fake s2cache service for the browser smoke test: one library paper, local search, and a PDF
 * (generated, one page of text) served through /fetch_pdf.
 *
 * Example:
 *   S2_PORT=9918 PDF_FILE=/tmp/p.pdf node tests/e2e/fake-s2.mjs
 */
import http from 'node:http'
import fs from 'node:fs'

const PDF = process.env.PDF_FILE || '/tmp/fake-s2.pdf'

/** A minimal one-page PDF with a line of text. */
function makePdf(text) {
  const content = `BT /F1 24 Tf 72 700 Td (${text}) Tj ET`
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offs = []
  objs.forEach((o, i) => {
    offs.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  out += offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return out
}
fs.writeFileSync(PDF, makePdf('Hello probing world'))
const PAPER = {
  paperId: 'pp1',
  title: 'Probing frozen encoders',
  abstract: 'We probe.',
  venue: 'ACL',
  year: 2024,
  authors: 'Ann Smith',
}
http
  .createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (u.pathname === '/local_search') {
      return res.end(
        JSON.stringify({ total: 1, results: [{ ...PAPER, snippet: 'we PROBE layers' }] }),
      )
    }
    if (u.pathname.startsWith('/fetch_pdf/')) {
      return res.end(JSON.stringify({ status: 'exists', uri: PDF }))
    }
    res.end(JSON.stringify({ error: 'error', message: 'not here' }))
  })
  .listen(+(process.env.S2_PORT || 9918))
