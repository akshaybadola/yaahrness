/**
 * Mock OpenAI-compatible chat server for the browser e2e test: it answers with scripted tool
 * calls when the user message contains a keyword (plot, react, break, sleep, shell, domain, askme,
 * writefile).
 *
 * Example:
 *   MOCK_PORT=9916 node tests/e2e/mock-llm.mjs
 *   # user says "plot" -> the model calls run_code with a script that saves plot.png
 */
import http from 'node:http'
import fs from 'node:fs'
/** Wrap a delta as one OpenAI-style SSE frame. */
const oa = (d) => `data: ${JSON.stringify({ choices: [{ delta: d }] })}\n\n`
const CODE = {
  plot: [
    'run_code',
    {
      language: 'python',
      code: "from PIL import Image, ImageDraw\nim = Image.new('RGB',(320,200),(30,60,120)); d = ImageDraw.Draw(im)\nfor i in range(0,320,20): d.line([(i,0),(320-i,200)],fill=(255,200,0),width=3)\nim.save('plot.png'); print('saved plot.png')",
    },
  ],
  react: [
    'run_code',
    {
      language: 'react',
      code: 'import { useState } from \'react\'\nexport default function App() {\n  const [n, setN] = useState(0)\n  return <button id="b" onClick={() => setN(n + 1)}>clicked {n}</button>\n}',
    },
  ],
  break: [
    'run_code',
    { language: 'python', code: "print('about to fail')\nraise ValueError('boom')" },
  ],
  sleep: [
    'run_code',
    { language: 'python', code: "import time\nprint('started', flush=True)\ntime.sleep(60)" },
  ],
  shell: ['bash', { command: 'echo from-bash > note.txt && cat note.txt' }],
  domain: ['egress_allow', { domain: 'huggingface.co', reason: 'download a model' }],
  askme: [
    'ask_user',
    { question: 'Which datasets?', choices: ['ASAP', 'ELLIPSE', 'TOEFL'], multi: true },
  ],
  writefile: ['fs_write', { path: 'notes.txt', content: 'alpha\nbeta\ngamma\n' }],
}
http
  .createServer((req, res) => {
    let b = ''
    req.on('data', (d) => (b += d))
    req.on('end', () => {
      const j = JSON.parse(b || '{}')
      fs.appendFileSync(
        process.env.MOCK_LOG || '/tmp/mock-llm.log',
        JSON.stringify({
          messages: j.messages,
          tools: (j.tools || []).map((t) => t.function.name),
        }) + '\n',
      )
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const last = j.messages.at(-1)
      /** Stream a plain text answer in small chunks and end the response. */
      const say = (t) => {
        for (const ch of t.match(/.{1,6}/gs) || []) {
          res.write(oa({ content: ch }))
        }
        res.write('data: [DONE]\n\n')
        res.end()
      }
      if (last.role === 'tool') {
        const c = last.content
        if (/denied/i.test(c)) {
          return say("Understood — I won't run it.")
        }
        if (/Cancelled|Interrupted/.test(c)) {
          return say('The run was stopped.')
        }
        if (/exit code: [1-9]/.test(c)) {
          return say('The code failed with a ValueError — **boom**.')
        }
        return say('Done. Here is the result for $y=x^2$.')
      }
      const text = typeof last.content === 'string' ? last.content : ''
      const key = Object.keys(CODE).find((k) => text.includes(k))
      if (!key || !j.tools) {
        return say('No tool needed.')
      }
      const [name, args] = CODE[key]
      const a = JSON.stringify(args)
      res.write(oa({ content: `Let me run that (${key}).` }))
      res.write(
        oa({
          tool_calls: [
            { index: 0, id: 'call_' + key, type: 'function', function: { name, arguments: '' } },
          ],
        }),
      )
      for (let i = 0; i < a.length; i += 40) {
        res.write(oa({ tool_calls: [{ index: 0, function: { arguments: a.slice(i, i + 40) } }] }))
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  .listen(+(process.env.MOCK_PORT || 9916))
