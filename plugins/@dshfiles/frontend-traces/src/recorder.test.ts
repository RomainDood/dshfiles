// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FrontendBatch } from './events.js'
import { FrontendRecorder, RafCounter, RateCap, type LongFrameEntry, type ResourceEntry } from './recorder.js'
import { DEFAULT_FRONTEND_TRACES_SETTINGS, type FrontendTracesSettingsValue } from './settings.js'

const { isChurn, longFrameEvent, MAX_EVENTS_PER_MINUTE, pagePath, pathOf, repaintingAnimations, slowRequestEvent, startRecorder, tallyMutations } =
  FrontendRecorder

const BUNDLE = 'http://localhost:3080/plugins/??@dshfiles/chat/client.js,@dshfiles/tool-meta/client.js&rev=47c017d66273'

const frame = (overrides: Partial<LongFrameEntry> = {}): LongFrameEntry => ({
  startTime: 1000,
  duration: 180,
  blockingDuration: 130,
  renderStart: 1150,
  styleAndLayoutStart: 1160,
  firstUIEventTimestamp: 0,
  scripts: [
    {
      duration: 20,
      invoker: 'MutationObserver',
      invokerType: 'classic-script',
      sourceFunctionName: 'small',
      sourceURL: BUNDLE,
      sourceCharPosition: 10,
      forcedStyleAndLayoutDuration: 0,
      pauseDuration: 0,
    },
    {
      duration: 140,
      invoker: 'FrameRequestCallback',
      invokerType: 'user-callback',
      sourceFunctionName: 'measure',
      sourceURL: BUNDLE,
      sourceCharPosition: 66631,
      forcedStyleAndLayoutDuration: 90,
      pauseDuration: 0,
    },
  ],
  ...overrides,
})

const request = (overrides: Partial<ResourceEntry> = {}): ResourceEntry => ({
  name: 'http://localhost:3080/api/dshx-batch?token=secret',
  initiatorType: 'fetch',
  startTime: 2000,
  duration: 2100,
  requestStart: 3500,
  responseStart: 4000,
  responseEnd: 4100,
  transferSize: 900,
  responseStatus: 200,
  ...overrides,
})

afterEach(() => {
  vi.useRealTimers()
  document.body.replaceChildren()
})

describe('long animation frames', () => {
  it('keeps the slowest scripts first, with what started them and the layout they forced', () => {
    const event = longFrameEvent(frame(), { timeOrigin: 1_700_000_000_000, thresholdMs: 100 })
    expect(event).toMatchObject({ kind: 'long-frame', at: 1_700_000_001_000, durationMs: 180, blockingMs: 130, renderMs: 30, input: false })
    expect(event?.scripts.map(script => [script.functionName, script.invoker, script.forcedLayoutMs, script.charPosition])).toEqual([
      ['measure', 'FrameRequestCallback', 90, 66631],
      ['small', 'MutationObserver', 0, 10],
    ])
  })

  it('ignores a frame under the threshold', () => {
    expect(longFrameEvent(frame({ duration: 80 }), { timeOrigin: 0, thresholdMs: 100 })).toBeUndefined()
  })
})

describe('slow requests', () => {
  it('splits a slow request into browser queue, server and download, without its query string', () => {
    expect(slowRequestEvent(request(), { timeOrigin: 1_700_000_000_000, thresholdMs: 1000 })).toEqual({
      kind: 'slow-request',
      at: 1_700_000_002_000,
      path: '/api/dshx-batch',
      initiator: 'fetch',
      durationMs: 2100,
      queuedMs: 1500,
      serverMs: 500,
      downloadMs: 100,
      transferBytes: 900,
      status: 200,
    })
  })

  it('leaves out a stream whose length is its download, and requests that are not fetches', () => {
    expect(
      slowRequestEvent(request({ requestStart: 2010, responseStart: 2050, responseEnd: 60_000, duration: 58_000 }), { timeOrigin: 0, thresholdMs: 1000 }),
    ).toBeUndefined()
    expect(slowRequestEvent(request({ initiatorType: 'script' }), { timeOrigin: 0, thresholdMs: 1000 })).toBeUndefined()
    expect(slowRequestEvent(request({ requestStart: 0, responseStart: 0 }), { timeOrigin: 0, thresholdMs: 1000 })).toBeUndefined()
  })

  it('never keeps a launch token from the page or a request URL', () => {
    expect(pathOf('http://127.0.0.1:3080/?token=abc')).toBe('/')
    expect(pagePath({ pathname: '/', search: '?token=abc&thread=session-1' })).toBe('/?thread=session-1')
  })
})

describe('redraw loops', () => {
  it('names the elements an idle page keeps restyling', () => {
    const span = document.createElement('span')
    span.className = 'dshx:bg-clip-text shimmer'
    const records = Array.from({ length: 60 }, () => ({ type: 'attributes' as const, attributeName: 'style', target: span }))
    const tally = tallyMutations([...records, { type: 'childList', attributeName: null, target: document.body }])
    expect(tally).toEqual({ styleWrites: 60, domWrites: 1, writeTargets: [{ target: 'span.dshx:bg-clip-text.shimmer', writes: 60 }] })
  })

  it('flags infinite animations the compositor cannot run alone, and passes transform loops', () => {
    const target = document.createElement('span')
    const animation = (keys: readonly string[], iterations: number) => ({
      playState: 'running',
      animationName: 'sweep',
      effect: { target, getKeyframes: () => [Object.fromEntries(keys.map(key => [key, '0']))], getTiming: () => ({ iterations }) },
    })
    expect(repaintingAnimations([animation(['transform', 'offset'], Infinity), animation(['backgroundPositionX'], Infinity), animation(['color'], 1)])).toEqual(
      {
        running: 3,
        repainting: [{ target: 'span', properties: 'backgroundPositionX', name: 'sweep' }],
      },
    )
  })

  it('counts animation-frame requests only while sampling, and names their caller', () => {
    const target = { requestAnimationFrame: (_callback: FrameRequestCallback) => 7 }
    const counter = new RafCounter()
    counter.install(target)
    counter.install(target)
    target.requestAnimationFrame(() => undefined)
    counter.start()
    for (let index = 0; index < 64; index += 1) expect(target.requestAnimationFrame(() => undefined)).toBe(7)
    const sample = counter.stop()
    expect(sample.calls).toBe(64)
    expect(sample.callers.reduce((sum, caller) => sum + caller.calls, 0)).toBe(64)
    expect(sample.callers[0]?.frame).toMatch(/recorder\.test\.ts/u)
  })

  it('judges a sample a loop from writes, frame requests or a repainting animation', () => {
    expect(isChurn({ styleWritesPerSecond: 60, rafCallsPerSecond: 0, repaintingAnimations: [] })).toBe(true)
    expect(isChurn({ styleWritesPerSecond: 1, rafCallsPerSecond: 300, repaintingAnimations: [] })).toBe(true)
    expect(isChurn({ styleWritesPerSecond: 1, rafCallsPerSecond: 1, repaintingAnimations: [] })).toBe(false)
  })
})

describe('the recorder', () => {
  it('caps each kind per minute and reports what it dropped', () => {
    const cap = new RateCap()
    const admitted = Array.from({ length: MAX_EVENTS_PER_MINUTE + 3 }, () => cap.admit('long-frame', 60_000)).filter(Boolean)
    expect(admitted).toHaveLength(MAX_EVENTS_PER_MINUTE)
    expect(cap.admit('slow-request', 60_000)).toBe(true)
    expect(cap.takeDropped()).toBe(3)
    expect(cap.admit('long-frame', 120_000)).toBe(true)
  })

  it('observes nothing while switched off, and starts and stops its observers live', () => {
    vi.useFakeTimers()
    const observed: string[] = []
    let disconnected = 0
    class FakeObserver implements PerformanceObserver {
      static readonly supportedEntryTypes = ['long-animation-frame', 'resource']
      readonly #callback: PerformanceObserverCallback
      constructor(callback: PerformanceObserverCallback) {
        this.#callback = callback
        instances.push(this)
      }
      observe(options: { readonly type?: string }): void {
        observed.push(options.type ?? '')
      }
      disconnect(): void {
        disconnected += 1
      }
      takeRecords(): PerformanceEntryList {
        return []
      }
      emit(entries: PerformanceEntryList): void {
        const list: PerformanceObserverEntryList = { getEntries: () => entries, getEntriesByName: () => [], getEntriesByType: () => [] }
        this.#callback(list, this)
      }
    }
    /** A long frame as the browser hands it over: the entry fields plus the frame's own. */
    const entry = (fields: LongFrameEntry): PerformanceEntry & LongFrameEntry => ({
      ...fields,
      entryType: 'long-animation-frame',
      name: 'long-animation-frame',
      toJSON: () => fields,
    })
    const instances: FakeObserver[] = []
    Object.defineProperty(window, 'PerformanceObserver', { configurable: true, value: FakeObserver })
    let settings: FrontendTracesSettingsValue = { ...DEFAULT_FRONTEND_TRACES_SETTINGS, enabled: false }
    const listeners = new Set<() => void>()
    const sent: FrontendBatch[] = []
    const stop = startRecorder({
      window,
      send: async batch => {
        sent.push(batch)
        return { accepted: batch.events.length }
      },
      settings: () => settings,
      subscribeSettings: listener => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      warn: () => undefined,
    })
    expect(observed).toEqual([])

    settings = { ...settings, enabled: true, frameChurn: false }
    for (const listener of listeners) listener()
    expect(observed).toEqual(['long-animation-frame', 'resource'])
    instances[0]?.emit([entry(frame())])
    vi.advanceTimersByTime(10_000)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.events[0]?.kind).toBe('long-frame')
    expect(sent[0]?.page.path).not.toContain('token')

    settings = { ...settings, enabled: false }
    for (const listener of listeners) listener()
    expect(disconnected).toBe(2)
    stop()
    expect(listeners.size).toBe(0)
  })
})
