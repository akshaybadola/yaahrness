/**
 * discovery plugin end to end: a fake s2cache HTTP service, a fake arXiv source server and the
 * scripted fake LLM. Checks the triage pipeline, UI-posted events, caching, and that the inbox is a
 * pure fold of the log. Also runs the plugin's Python unit tests. Skipped without python3.
 *
 * Example:
 *   REPO=$PWD node --test tests/discovery.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { boot, events, allowAll, tmp, REPO } from './helpers.mjs'

let py = true
try {
  execFileSync('python3', ['--version'])
} catch {
  py = false
}
const t = { skip: !py && 'python3 missing' }

/** A minimal PaperDetails dict. */
const P = (paperId, title, extra = {}) => ({
  paperId,
  title,
  abstract: `Abstract of ${title}.`,
  venue: 'ACL',
  year: 2024,
  authors: [{ authorId: '1', name: 'A. Author' }],
  citationCount: 10,
  influentialCitationCount: 1,
  externalIds: {},
  ...extra,
})

const GRAPH = {
  s1: {
    details: P('s1', 'Seed one'),
    citations: [
      P('c1', 'Relevant probing A', { externalIds: { ArXiv: '2101.00001' } }),
      P('c2', 'Unrelated survey of everything'),
      P('c3', 'Relevant probing B'),
    ],
    references: [P('c4', 'Old irrelevant work', { year: 1999 })],
  },
  s2: {
    details: P('s2', 'Seed two'),
    citations: [
      { citingPaper: P('c1', 'Relevant probing A', { externalIds: { ArXiv: '2101.00001' } }) },
      P('c5', 'Irrelevant X'),
    ],
    references: [],
  },
  x1: {
    details: P('x1', 'Paper with a bibliography', { externalIds: { ArXiv: '2202.00002' } }),
    citations: [],
    references: [
      P('r-doi', 'Some journal paper', { externalIds: { DOI: '10.1234/ABC' } }),
      P('r-ax', 'Deep contextual things', { externalIds: { ArXiv: '1810.04805' } }),
      P('r-fz', 'Probing classifiers: promises, shortcomings, and advances', {
        authors: [{ name: 'Yonatan Belinkov' }],
        year: 2022,
      }),
    ],
  },
}

/** A .bbl as arXiv submissions ship it (natbib style, no .bib). */
const BBL = String.raw`\begin{thebibliography}{3}
\bibitem[A(2020)]{doi20} A. Author.
\newblock Some journal paper.
\newblock \emph{J}, 2020. doi:10.1234/abc.
\bibitem[B(2019)]{bert} J. Devlin and M. Chang.
\newblock {BERT}: something else entirely.
\newblock \emph{arXiv preprint arXiv:1810.04805}, 2019.
\bibitem[Belinkov(2022)]{belinkov} Yonatan Belinkov.
\newblock Probing classifiers: Promises, shortcomings, and advances.
\newblock \emph{Computational Linguistics}, 2022.
\bibitem[C(2021)]{missing} C. Nobody.
\newblock A paper nobody cites.
\newblock 2021.
\end{thebibliography}`

/** Start the fake s2cache + arXiv server; returns {url, close, recBodies}. */
async function fakeServices() {
  const dir = tmp('arxiv-')
  fs.mkdirSync(path.join(dir, 'src', 'sec'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'src', 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nLATEXBODY\n\\input{sec/intro}\n\\end{document}\n',
  )
  fs.writeFileSync(path.join(dir, 'src', 'sec', 'intro.tex'), 'INTRO-INLINED % a comment\n')
  execFileSync('tar', ['czf', path.join(dir, 'src.tgz'), '-C', path.join(dir, 'src'), '.'])
  const tgz = fs.readFileSync(path.join(dir, 'src.tgz'))
  fs.mkdirSync(path.join(dir, 'bib'))
  fs.writeFileSync(
    path.join(dir, 'bib', 'main.tex'),
    '\\documentclass{article}\\begin{document}x\\end{document}',
  )
  fs.writeFileSync(path.join(dir, 'bib', 'main.bbl'), BBL)
  execFileSync('tar', ['czf', path.join(dir, 'bib.tgz'), '-C', path.join(dir, 'bib'), '.'])
  const bibTgz = fs.readFileSync(path.join(dir, 'bib.tgz'))
  const recBodies = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const u = new URL(req.url, 'http://x')
      if (u.pathname === '/s2_paper_local') {
        const g = GRAPH[u.searchParams.get('ssid')]
        res.writeHead(g ? 200 : 404, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify(g || { error: 'not found' }))
      }
      if (u.pathname === '/s2_recommendations') {
        recBodies.push(JSON.parse(body))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify([P('r1', 'Relevant recommended paper')]))
      }
      if (u.pathname === '/src/2202.00002') {
        res.writeHead(200)
        return res.end(bibTgz)
      }
      if (u.pathname === '/src/2101.00001') {
        res.writeHead(200)
        return res.end(tgz)
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}`
  return { url, recBodies, close: () => new Promise((r) => server.close(r)) }
}

/** Fake model: judges by title, summarizes with a fixed JSON, records which prompts it saw. */
function scriptModel(n = 60) {
  for (let i = 0; i < n; i++) {
    globalThis.__llm.script.push((req) => {
      const text = req.messages[0].content
      if (text.startsWith('You screen research papers')) {
        const relevant = /"title": "Relevant/.test(text)
        return {
          content:
            '```json\n' +
            JSON.stringify({
              relevant,
              score: relevant ? 0.9 : 0.1,
              why: relevant ? 'uses probes' : 'off-topic',
              scope: 'probing',
            }) +
            '\n```',
        }
      }
      const tier =
        text.includes('LATEXBODY') && text.includes('INTRO-INLINED')
          ? 'latex-seen'
          : 'abstract-seen'
      return {
        content: JSON.stringify({ key_idea: tier, datasets: 'SST-2', method: { 1: 'probe' } }),
      }
    })
  }
}

test('discovery: import, objective, run, inbox, decision, second run uses caches', t, async () => {
  const svc = await fakeServices()
  const b = await boot({
    plugins: ['fake-llm', 'discovery'],
    config: {
      plugins: {
        config: {
          discovery: {
            s2: { url: svc.url },
            arxiv: { srcUrl: svc.url + '/src/{id}' },
            limits: { judge: 10, summarize: 10 },
          },
        },
      },
    },
  })
  try {
    assert.equal(
      b.kernel.plugins.get('discovery').status,
      'loaded',
      b.kernel.plugins.get('discovery').error,
    )
    allowAll(b)
    const s = (await b.api('POST', '/sessions', { title: 'triage' })).json.id
    const post = (kind, payload) => b.api('POST', `/sessions/${s}/events`, { kind, payload })
    const tool = (name, args = {}) =>
      b.kernel.tools.dispatch(s, { id: name + Math.random(), name, args })

    assert.match((await tool('discovery_run')).content, /no objective/)
    assert.equal(
      (
        await post('discovery.import', {
          tags: { probing: [{ PAPERID: 's1', NOTES: 'I care about linear probes' }, 's2'] },
        })
      ).status,
      200,
    )
    assert.equal(
      (
        await post('discovery.objective', {
          text: 'Recover human features from frozen LM embeddings with probes',
          preferences: { exclude_keywords: ['survey'] },
        })
      ).status,
      200,
    )

    scriptModel()
    const r1 = await tool('discovery_run')
    assert.equal(r1.ok, true, r1.content)
    const counts = r1.data.data.counts
    assert.equal(counts.candidates, 6, JSON.stringify(counts)) // c1..c5 + r1
    assert.equal(counts.screened_out, 1) // the survey
    assert.equal(counts.judged, 5)
    assert.equal(counts.relevant, 3)
    assert.equal(counts.summarized, 3)
    assert.deepEqual([...r1.data.data.inbox].sort(), ['c1', 'c3', 'r1'])
    assert.equal(events(b, s, 'llm_call').length, 8, 'every model call is logged')

    const judgePrompts = globalThis.__llm.requests
      .map((q) => q.messages[0].content)
      .filter((x) => x.startsWith('You screen'))
    const c1Prompt = judgePrompts.find((x) => x.includes('Relevant probing A'))
    assert.match(c1Prompt, /I care about linear probes/, 'Emacs note of the seed reaches the judge')

    const c1 = (await tool('discovery_paper', { paper_id: 'c1' })).data.data
    assert.equal(c1.summary.source_tier, 'latex')
    assert.equal(
      c1.summary.key_idea,
      'latex-seen',
      'flattened LaTeX with \\input reached the model',
    )
    assert.deepEqual(c1.summary.datasets, ['SST-2'])
    assert.equal(c1.sources.length, 2, 'found from both seeds')
    const c3 = (await tool('discovery_paper', { paper_id: 'c3' })).data.data
    assert.equal(c3.summary.source_tier, 'abstract')

    assert.equal(
      (
        await post('discovery.decision', {
          paper_id: 'c3',
          decision: 'reject',
          reasons: ['not probing'],
        })
      ).status,
      200,
    )
    assert.equal(
      (await post('discovery.decision', { paper_id: 'c1', decision: 'accept' })).status,
      200,
    )
    await post('discovery.decision', { paper_id: 'zz', decision: 'maybe' }) // malformed: ignored by the fold
    const inbox = (await tool('discovery_inbox')).data.data.map((x) => x.paper_id)
    assert.deepEqual(inbox, ['r1'])

    const before = globalThis.__llm.requests.length
    const r2 = await tool('discovery_run')
    assert.equal(r2.ok, true, r2.content)
    assert.equal(r2.data.data.counts.candidates, 0, 'nothing new')
    assert.equal(globalThis.__llm.requests.length, before, 'no model call repeated')
    assert.deepEqual(svc.recBodies.at(-1).neg_ids, ['c3'], 'rejections are negative examples')
    assert.ok(svc.recBodies.at(-1).pos_ids.includes('c1'), 'accepted papers become seeds')

    const r3 = await b.api('POST', `/sessions/${s}/events`, {
      kind: 'discovery.secret',
      payload: {},
    })
    assert.equal(r3.status, 403)
  } finally {
    await b.close()
    await svc.close()
  }
})

test('discovery: llm budget stops the run early and the next run resumes', t, async () => {
  const svc = await fakeServices()
  const b = await boot({
    plugins: ['fake-llm', 'discovery'],
    config: {
      plugins: {
        config: {
          discovery: {
            s2: { url: svc.url, recommend: null },
            arxiv: { srcUrl: svc.url + '/src/{id}' },
          },
        },
      },
    },
  })
  try {
    allowAll(b)
    const s = (await b.api('POST', '/sessions', { title: 'budget' })).json.id
    const post = (kind, payload) => b.api('POST', `/sessions/${s}/events`, { kind, payload })
    const tool = (name, args = {}) =>
      b.kernel.tools.dispatch(s, { id: name + Math.random(), name, args })
    await post('discovery.import', { tags: { p: ['s1'] } })
    await post('discovery.objective', { text: 'probes' })
    scriptModel()
    const r1 = await tool('discovery_run', { limits: { llmCalls: 2 } })
    assert.match(r1.content, /budget exhausted/)
    assert.equal(events(b, s, 'llm_call').length, 2)
    const r2 = await tool('discovery_run', { limits: { llmCalls: 20 } })
    assert.equal(r2.ok, true, r2.content)
    assert.deepEqual([...r2.data.data.inbox].sort(), ['c1', 'c3'])
  } finally {
    await b.close()
    await svc.close()
  }
})

test('discovery: resolve citation keys from a .bbl against S2 references', t, async () => {
  const svc = await fakeServices()
  const b = await boot({
    plugins: ['fake-llm', 'discovery'],
    config: {
      plugins: {
        config: {
          discovery: { s2: { url: svc.url }, arxiv: { srcUrl: svc.url + '/src/{id}' } },
        },
      },
    },
  })
  try {
    allowAll(b)
    const s = (await b.api('POST', '/sessions', { title: 'cites' })).json.id
    const r = await b.kernel.tools.dispatch(s, {
      id: 'rc1',
      name: 'discovery_resolve_citations',
      args: { paper_id: 'x1' },
    })
    assert.equal(r.ok, true, r.content)
    const by = Object.fromEntries(r.data.data.items.map((i) => [i.key, i]))
    assert.equal(by.doi20.method, 'doi')
    assert.equal(by.doi20.paper.paperId, 'r-doi')
    assert.equal(by.bert.method, 'arxiv')
    assert.equal(by.bert.paper.paperId, 'r-ax')
    assert.equal(by.belinkov.method, 'title')
    assert.equal(by.missing.method, 'none')
    assert.match(r.content, /^3\/4 citation keys/)
  } finally {
    await b.close()
    await svc.close()
  }
})

test('discovery: python unit tests (source flattening, fold, heuristic)', t, () => {
  execFileSync('python3', ['-m', 'unittest', '-q', 'test_discovery'], {
    cwd: path.join(REPO, 'plugins/discovery'),
    stdio: 'pipe',
  })
})
