import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { BundleMap, BundlePositions } from './bundle-map.mjs'
import { SlowdownReport } from './report.mjs'

const { cleanSource, decodeVlq, lineColumnOf, lineStartsOf, ownerOfUrl, pluginsOfUrl } = BundlePositions
const { formatReport, machineReading, parseStackFrame, parseTime, resolveEntries } = SlowdownReport

const URL = 'http://localhost:3080/plugins/??@dshfiles/chat/client.js,@dshfiles/tool-meta/client.js&rev=47c017d66273'

// Two sections: chat on lines 0–1, tool-meta from line 2. Each maps its generated column 0 to its source line.
// "AAAA" = [0,0,0,0]; "AACA" = [0,0,1,0] (next source line).
const map = {
  version: 3,
  sections: [
    { offset: { line: 0, column: 0 }, map: { version: 3, sources: ['../../src/native/chat/annotation-marks.tsx'], names: [], mappings: 'AAAA;AACA' } },
    {
      offset: { line: 2, column: 0 },
      map: {
        version: 3,
        sources: ['/node_modules/.pnpm/motion-dom@14.9.0/node_modules/motion-dom/dist/es/frameloop/batcher.mjs'],
        names: ['h'],
        mappings: 'AAAAA',
      },
    },
  ],
}
const text = 'chat line one\nchat line two\ntool-meta line\n'

describe('bundle positions', () => {
  it('decodes base64 VLQ segments', () => {
    assert.deepEqual(decodeVlq('AAAA'), [0, 0, 0, 0])
    assert.deepEqual(decodeVlq('AACA'), [0, 0, 1, 0])
    assert.deepEqual(decodeVlq('D'), [-1])
    assert.deepEqual(decodeVlq('gB'), [16])
  })

  it('names the plugins of a combined bundle in section order, and other owners', () => {
    assert.deepEqual(pluginsOfUrl(URL), ['@dshfiles/chat', '@dshfiles/tool-meta'])
    assert.equal(ownerOfUrl(URL), undefined)
    assert.equal(ownerOfUrl('http://localhost:3080/assets/index-ghOpC9uV.js'), 'shell (index.js)')
    assert.equal(ownerOfUrl('chrome-extension://abc/app/x.js'), 'extension abc')
    assert.equal(ownerOfUrl(''), '(native)')
  })

  it('maps a line and column to the plugin section and its source line', () => {
    const bundle = new BundleMap({ url: URL, map, text })
    assert.deepEqual(bundle.resolve({ line: 1, column: 4 }), { plugin: '@dshfiles/chat', source: 'src/native/chat/annotation-marks.tsx', line: 2, name: null })
    assert.deepEqual(bundle.resolve({ line: 2, column: 3 }), {
      plugin: '@dshfiles/tool-meta',
      source: 'motion-dom/dist/es/frameloop/batcher.mjs',
      line: 1,
      name: 'h',
    })
  })

  it('maps a Long Animation Frames character offset through the bundle text', () => {
    const bundle = new BundleMap({ url: URL, map, text })
    assert.deepEqual(lineColumnOf(lineStartsOf(text), 30), { line: 2, column: 2 })
    assert.equal(bundle.resolve({ charPosition: 30 }).plugin, '@dshfiles/tool-meta')
    assert.equal(bundle.resolve({ charPosition: -1 }).source, null)
  })

  it("keeps a dependency's package name and drops the build prefix", () => {
    assert.equal(cleanSource('../../../node_modules/.pnpm/effect@4.1.2/node_modules/effect/dist/Schema.js'), 'effect/dist/Schema.js')
    assert.equal(cleanSource('../../plugins/@dshfiles/chat/src/x.tsx'), 'plugins/@dshfiles/chat/src/x.tsx')
  })
})

describe('the report', () => {
  it('reads a clock time on a given day and a stack frame line', () => {
    const at = new Date(parseTime('18:02', '2026-11-30'))
    assert.equal(at.getHours(), 18)
    assert.equal(at.getMinutes(), 2)
    assert.throws(() => parseTime('tomorrow'), /ISO 8601/u)
    assert.deepEqual(parseStackFrame(`at h (${URL}:3:25589)`), { fn: 'h', url: URL, line: 3, column: 25589 })
  })

  it('flags a saturated machine and names its busiest processes', () => {
    const reading = machineReading({
      at: 1,
      cpuCount: 8,
      loadAverage1m: 19.2,
      loadAverage5m: 20,
      memoryFreeMb: 2048,
      memoryTotalMb: 16384,
      topProcesses: [{ pid: 1, cpuPercent: 75.3, rssMb: 800, name: 'Google Chrome Helper' }],
    })
    assert.equal(reading.pressure, 2.4)
    assert.match(reading.text, /load 19.2 on 8 cores, 2 GB free; busiest: Google Chrome Helper 75%/u)
  })

  it('attributes frame time to plugins and reads the window', async () => {
    const resolver = { resolve: async () => ({ owner: '@dshfiles/chat', source: 'src/native/chat/annotation-marks.tsx', line: 81, name: 'measure' }) }
    const machine = { at: 1, cpuCount: 8, loadAverage1m: 2, loadAverage5m: 2, memoryFreeMb: 4096, memoryTotalMb: 16384, topProcesses: [] }
    const entries = [
      {
        receivedAt: 2,
        page: { tab: 't', path: '/', visible: true, dropped: 0 },
        machine,
        events: [
          {
            kind: 'long-frame',
            at: Date.parse('2026-11-30T17:02:00Z'),
            durationMs: 240,
            blockingMs: 190,
            renderMs: 20,
            input: false,
            scripts: [
              {
                durationMs: 200,
                invoker: 'FrameRequestCallback',
                invokerType: 'user-callback',
                functionName: 'c',
                sourceUrl: URL,
                charPosition: 10,
                forcedLayoutMs: 120,
                pauseMs: 0,
              },
            ],
          },
          {
            kind: 'slow-request',
            at: Date.parse('2026-11-30T17:02:01Z'),
            path: '/api/dshx-batch',
            initiator: 'fetch',
            durationMs: 1800,
            queuedMs: 1500,
            serverMs: 300,
            downloadMs: 1,
            transferBytes: 900,
            status: 200,
          },
        ],
      },
    ]
    const events = await resolveEntries(entries, resolver)
    const report = formatReport({ fromMs: Date.parse('2026-11-30T17:00:00Z'), toMs: Date.parse('2026-11-30T17:05:00Z'), events, journal: '/j' })
    assert.match(report, /@dshfiles\/chat: 200 ms/u)
    assert.match(report, /forced layout 120 ms/u)
    assert.match(report, /→ browser queue/u)
    assert.match(report, /Page code dominates: @dshfiles\/chat first/u)
  })

  it('says how to recover when the window holds nothing', () => {
    assert.match(formatReport({ fromMs: 0, toMs: 1, events: [], journal: '/j' }), /widen the window/u)
  })
})
