import type { FrameChurnEvent, FrameScript, FrontendBatch, FrontendEvent, LongFrameEvent, SlowRequestEvent } from './events.js'
import type { FrontendTracesSettingsValue } from './settings.js'

/**
 * The browser half's recorders, free of the plugin runtime so tests drive them with fake entries and a fake clock.
 * Every observer is created only while its switch is on and torn down when it goes off; a hidden tab records nothing
 * (the browser throttles it, so its numbers say nothing about the page).
 */

/** Per kind and per minute: a page that stutters for an hour writes a bounded journal. */
const MAX_EVENTS_PER_MINUTE = 30
const FLUSH_EVERY_MS = 10_000
const FLUSH_AT_EVENTS = 40
const CHURN_EVERY_MS = 60_000
const CHURN_SAMPLE_MS = 1_000
/** Sampled before a minute of redraws counts: nobody pointed, typed or scrolled for this long. */
const IDLE_BEFORE_SAMPLE_MS = 10_000
/** Style or class writes per second, or animation-frame requests per second, that make an idle minute a redraw loop. */
const CHURN_WRITES_PER_SECOND = 20
const CHURN_RAF_PER_SECOND = 30
/** One call stack in this many is read: a page asking 300 frames a second pays for ten stacks. */
const RAF_STACK_EVERY = 32
const COMPOSITOR_ONLY = new Set(['transform', 'opacity', 'offset', 'easing', 'composite', 'computedOffset', 'translate', 'rotate', 'scale'])

const round = (value: number): number => Math.round(value * 10) / 10

/** Origin and query string stay out of the journal: a launch URL carries a token there. */
const pathOf = (url: string): string => {
  try {
    const parsed = new URL(url, 'http://local.invalid')
    return parsed.pathname.slice(0, 300)
  } catch {
    return url.split('?')[0]?.slice(0, 300) ?? ''
  }
}

/** The page's own path plus the thread it shows; never the query string, which holds the launch token on first load. */
const pagePath = (location: Pick<Location, 'pathname' | 'search'>): string => {
  const thread = new URLSearchParams(location.search).get('thread')
  return `${location.pathname}${thread === null ? '' : `?thread=${thread}`}`.slice(0, 300)
}

/** Shape of a `long-animation-frame` entry the recorder reads (Chrome 123+). */
export interface LongFrameEntry {
  readonly startTime: number
  readonly duration: number
  readonly blockingDuration: number
  readonly renderStart: number
  readonly styleAndLayoutStart: number
  readonly firstUIEventTimestamp: number
  readonly scripts: ReadonlyArray<{
    readonly duration: number
    readonly invoker: string
    readonly invokerType: string
    readonly sourceFunctionName: string
    readonly sourceURL: string
    readonly sourceCharPosition: number
    readonly forcedStyleAndLayoutDuration: number
    readonly pauseDuration: number
  }>
}

const longFrameEvent = (entry: LongFrameEntry, input: { readonly timeOrigin: number; readonly thresholdMs: number }): LongFrameEvent | undefined => {
  if (entry.duration < input.thresholdMs) return undefined
  const frameEnd = entry.startTime + entry.duration
  const scripts: FrameScript[] = [...entry.scripts]
    .sort((left, right) => right.duration - left.duration)
    .slice(0, 8)
    .map(script => ({
      durationMs: round(script.duration),
      invoker: script.invoker.slice(0, 300),
      invokerType: script.invokerType.slice(0, 64),
      functionName: script.sourceFunctionName.slice(0, 300),
      sourceUrl: script.sourceURL.slice(0, 4096),
      charPosition: Number.isFinite(script.sourceCharPosition) ? script.sourceCharPosition : -1,
      forcedLayoutMs: round(script.forcedStyleAndLayoutDuration),
      pauseMs: round(script.pauseDuration),
    }))
  const renderStart = entry.renderStart > 0 ? entry.renderStart : frameEnd
  return {
    kind: 'long-frame',
    at: Math.round(input.timeOrigin + entry.startTime),
    durationMs: round(entry.duration),
    blockingMs: round(entry.blockingDuration),
    renderMs: round(Math.max(0, frameEnd - renderStart)),
    input: entry.firstUIEventTimestamp > 0,
    scripts,
  }
}

/** A Long Animation Frames entry, checked field by field: the API is new and its shape is read, not assumed. */
const isLongFrameEntry = (entry: PerformanceEntry): entry is PerformanceEntry & LongFrameEntry =>
  'scripts' in entry &&
  Array.isArray(entry.scripts) &&
  'blockingDuration' in entry &&
  typeof entry.blockingDuration === 'number' &&
  'renderStart' in entry &&
  typeof entry.renderStart === 'number' &&
  'firstUIEventTimestamp' in entry &&
  entry.scripts.every((script: Partial<LongFrameEntry['scripts'][number]> | null) => typeof script?.sourceURL === 'string')

/** Shape of a `resource` timing entry the recorder reads. */
export interface ResourceEntry {
  readonly name: string
  readonly initiatorType: string
  readonly startTime: number
  readonly duration: number
  readonly requestStart: number
  readonly responseStart: number
  readonly responseEnd: number
  readonly transferSize: number
  readonly responseStatus?: number
}

/**
 * A request that kept the page waiting: its queue plus server time crossed the threshold. A stream (an event source,
 * a long poll answered in pieces) is long only in its download and stays out: its length is its job.
 */
const slowRequestEvent = (entry: ResourceEntry, input: { readonly timeOrigin: number; readonly thresholdMs: number }): SlowRequestEvent | undefined => {
  if (entry.initiatorType !== 'fetch' && entry.initiatorType !== 'xmlhttprequest') return undefined
  // Cross-origin entries without Timing-Allow-Origin read 0 here: their split is unknown, so they are not judged.
  if (entry.requestStart <= 0 || entry.responseStart <= 0) return undefined
  const queuedMs = Math.max(0, entry.requestStart - entry.startTime)
  const serverMs = Math.max(0, entry.responseStart - entry.requestStart)
  if (queuedMs + serverMs < input.thresholdMs) return undefined
  return {
    kind: 'slow-request',
    at: Math.round(input.timeOrigin + entry.startTime),
    path: pathOf(entry.name),
    initiator: entry.initiatorType,
    durationMs: round(entry.duration),
    queuedMs: round(queuedMs),
    serverMs: round(serverMs),
    downloadMs: round(Math.max(0, entry.responseEnd - entry.responseStart)),
    transferBytes: entry.transferSize,
    status: entry.responseStatus ?? 0,
  }
}

const isResourceEntry = (entry: PerformanceEntry): entry is PerformanceEntry & ResourceEntry =>
  'initiatorType' in entry &&
  typeof entry.initiatorType === 'string' &&
  'requestStart' in entry &&
  typeof entry.requestStart === 'number' &&
  'responseStart' in entry &&
  typeof entry.responseStart === 'number' &&
  'responseEnd' in entry &&
  'transferSize' in entry

/** Counts per kind per minute; the batch reports how many it dropped. */
export class RateCap {
  #minute = -1
  readonly #counts = new Map<string, number>()
  #dropped = 0

  admit(kind: string, now: number): boolean {
    const minute = Math.floor(now / 60_000)
    if (minute !== this.#minute) {
      this.#minute = minute
      this.#counts.clear()
    }
    const used = this.#counts.get(kind) ?? 0
    if (used >= MAX_EVENTS_PER_MINUTE) {
      this.#dropped += 1
      return false
    }
    this.#counts.set(kind, used + 1)
    return true
  }

  takeDropped(): number {
    const dropped = this.#dropped
    this.#dropped = 0
    return dropped
  }
}

/** A short CSS-like name for an element: `span.dshx:truncate` or `div#root`. */
const describeElement = (node: Node | null): string => {
  if (node === null) return '?'
  if (!(node instanceof Element)) return node.nodeName.toLowerCase()
  const id = node.id === '' ? '' : `#${node.id}`
  const classes = [...node.classList]
    .slice(0, 3)
    .map(name => `.${name}`)
    .join('')
  return `${node.tagName.toLowerCase()}${id}${classes}`.slice(0, 200)
}

/**
 * Counts `requestAnimationFrame` calls on `window` while a sample runs, reading a call stack now and then to name the
 * caller. The wrapper stays installed and passes every call straight through, so a library that kept a reference to it
 * keeps working; outside a sample it only checks a flag. A library that kept the browser's own function before this
 * plugin loaded is not counted: its writes still show in the style counts.
 */
export class RafCounter {
  #counting = false
  /** Wrappers already installed, so a second install (a plugin reload) does not wrap the wrapper. */
  static readonly #wrappers = new WeakSet<(callback: FrameRequestCallback) => number>()
  #calls = 0
  readonly #callers = new Map<string, number>()

  install(target: { requestAnimationFrame: (callback: FrameRequestCallback) => number }): void {
    const original = target.requestAnimationFrame
    if (RafCounter.#wrappers.has(original)) return
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the wrapper must keep the page's `this` for the original.
    const counter = this
    const wrapped = function (this: typeof target | undefined, callback: FrameRequestCallback): number {
      if (counter.#counting) counter.#note()
      return original.call(this ?? target, callback)
    }
    RafCounter.#wrappers.add(wrapped)
    target.requestAnimationFrame = wrapped
  }

  #note(): void {
    this.#calls += 1
    if (this.#calls % RAF_STACK_EVERY !== 1) return
    // Line 0 is "Error", 1 this method, 2 the wrapper, 3 the caller.
    const frame = new Error().stack?.split('\n')[3]?.trim().slice(0, 4400)
    if (frame !== undefined) this.#callers.set(frame, (this.#callers.get(frame) ?? 0) + RAF_STACK_EVERY)
  }

  start(): void {
    this.#counting = true
    this.#calls = 0
    this.#callers.clear()
  }

  stop() {
    this.#counting = false
    const callers = [...this.#callers]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 6)
      .map(([frame, calls]) => ({ frame, calls }))
    return { calls: this.#calls, callers }
  }
}

interface AnimationLike {
  readonly playState: string
  readonly effect: {
    readonly target?: Element | null
    getKeyframes?: () => ReadonlyArray<Record<string, string | number | null | undefined>>
    getTiming?: () => { readonly iterations?: number | null }
  } | null
  readonly animationName?: string
}

/** Running infinite animations that animate something besides transform and opacity: each repaints every frame. */
const repaintingAnimations = (animations: readonly AnimationLike[]) => {
  let running = 0
  const repainting: Array<FrameChurnEvent['repaintingAnimations'][number]> = []
  for (const animation of animations) {
    if (animation.playState !== 'running') continue
    running += 1
    const effect = animation.effect
    if (effect === null || effect.getTiming?.().iterations !== Infinity) continue
    const properties = [...new Set((effect.getKeyframes?.() ?? []).flatMap(frame => Object.keys(frame)))].filter(key => !COMPOSITOR_ONLY.has(key))
    if (properties.length === 0 || repainting.length >= 8) continue
    repainting.push({
      target: describeElement(effect.target ?? null),
      properties: properties.join(',').slice(0, 200),
      name: (animation.animationName ?? '').slice(0, 120),
    })
  }
  return { running, repainting }
}

/** Mutation counts of one sample, by the element written. */
const tallyMutations = (records: ReadonlyArray<Pick<MutationRecord, 'type' | 'attributeName' | 'target'>>) => {
  let styleWrites = 0
  let domWrites = 0
  const targets = new Map<Node, number>()
  for (const record of records) {
    if (record.type === 'attributes' && (record.attributeName === 'style' || record.attributeName === 'class')) {
      styleWrites += 1
      targets.set(record.target, (targets.get(record.target) ?? 0) + 1)
    } else domWrites += 1
  }
  const writeTargets = [...targets]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 6)
    .map(([node, writes]) => ({ target: describeElement(node), writes }))
  return { styleWrites, domWrites, writeTargets }
}

/** Whether a one-second sample is a redraw loop worth a journal line. */
const isChurn = (sample: Pick<FrameChurnEvent, 'styleWritesPerSecond' | 'rafCallsPerSecond' | 'repaintingAnimations'>): boolean =>
  sample.styleWritesPerSecond >= CHURN_WRITES_PER_SECOND || sample.rafCallsPerSecond >= CHURN_RAF_PER_SECOND || sample.repaintingAnimations.length > 0

/** The page fields a batch carries, filled one by one: the optional ones only when the browser reports them. */
type MutablePageInfo = { -readonly [Key in keyof FrontendBatch['page']]: FrontendBatch['page'][Key] }

export interface RecorderEnvironment {
  readonly window: Window & typeof globalThis
  readonly send: (batch: FrontendBatch) => Promise<{ readonly accepted: number }>
  readonly settings: () => FrontendTracesSettingsValue
  readonly subscribeSettings: (listener: () => void) => () => void
  readonly warn: (message: string, error: unknown) => void
}

/** Installs the recorders the settings ask for, re-installs them when the settings change, and stops everything on dispose. */
const startRecorder = (env: RecorderEnvironment): (() => void) => {
  const view = env.window
  const document = view.document
  const tab = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const cap = new RateCap()
  const raf = new RafCounter()
  let buffer: FrontendEvent[] = []
  let lastInputAt = 0
  let stopRecorders: Array<() => void> = []

  const page = (): FrontendBatch['page'] => {
    // SAFETY: `performance.memory` is Chrome's non-standard heap reading; other browsers lack it, as the optional type says.
    const memory = (view.performance as Performance & { readonly memory?: { readonly usedJSHeapSize: number } }).memory
    const info: MutablePageInfo = {
      tab,
      path: pagePath(view.location),
      visible: document.visibilityState === 'visible',
      dropped: cap.takeDropped(),
    }
    if (memory !== undefined) info.heapUsedMb = Math.round(memory.usedJSHeapSize / (1024 * 1024))
    if (view.navigator.hardwareConcurrency > 0) info.cores = view.navigator.hardwareConcurrency
    return info
  }

  const flush = (): void => {
    if (buffer.length === 0) return
    // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: `buffer` is replaced on the next line.
    const events = buffer
    buffer = []
    env.send({ page: page(), events }).catch((error: unknown) => {
      env.warn('frontend-traces: a batch of slow moments could not reach DSH and is lost', error)
    })
  }

  const push = (event: FrontendEvent): void => {
    if (!cap.admit(event.kind, event.at)) return
    buffer.push(event)
    if (buffer.length >= FLUSH_AT_EVENTS) flush()
  }

  const visible = (): boolean => document.visibilityState === 'visible'

  const observe = (type: string, onEntries: (entries: readonly PerformanceEntry[]) => void): (() => void) => {
    if (typeof view.PerformanceObserver === 'undefined' || !(view.PerformanceObserver.supportedEntryTypes ?? []).includes(type)) return () => undefined
    const observer = new view.PerformanceObserver(list => {
      if (visible()) onEntries(list.getEntries())
    })
    observer.observe({ type, buffered: false })
    return () => observer.disconnect()
  }

  let stopSample: (() => void) | undefined
  const sampleChurn = (): void => {
    if (!visible() || Date.now() - lastInputAt < IDLE_BEFORE_SAMPLE_MS) return
    const records: MutationRecord[] = []
    const mutations = new view.MutationObserver(found => {
      records.push(...found)
    })
    mutations.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['style', 'class'] })
    raf.start()
    const startedAt = Date.now()
    // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot, compared with `lastInputAt` a second later.
    const inputBefore = lastInputAt
    const done = view.setTimeout(() => {
      records.push(...mutations.takeRecords())
      mutations.disconnect()
      const rafs = raf.stop()
      stopSample = undefined
      // Someone used the page meanwhile, or it went hidden: the sample says nothing about an idle page.
      if (lastInputAt !== inputBefore || !visible()) return
      const sampleMs = Date.now() - startedAt
      const perSecond = (value: number): number => round((value * 1000) / Math.max(1, sampleMs))
      const tally = tallyMutations(records)
      const running: readonly AnimationLike[] = typeof document.getAnimations === 'function' ? document.getAnimations() : []
      const animations = repaintingAnimations(running)
      const event: FrameChurnEvent = {
        kind: 'frame-churn',
        at: Date.now(),
        sampleMs,
        styleWritesPerSecond: perSecond(tally.styleWrites),
        domWritesPerSecond: perSecond(tally.domWrites),
        rafCallsPerSecond: perSecond(rafs.calls),
        writeTargets: tally.writeTargets,
        rafCallers: rafs.callers,
        runningAnimations: animations.running,
        repaintingAnimations: animations.repainting,
      }
      if (isChurn(event)) push(event)
    }, CHURN_SAMPLE_MS)
    stopSample = () => {
      view.clearTimeout(done)
      mutations.disconnect()
      raf.stop()
    }
  }

  const install = (): void => {
    for (const stop of stopRecorders) stop()
    stopRecorders = []
    const settings = env.settings()
    if (!settings.enabled) {
      flush()
      return
    }
    const timeOrigin = view.performance.timeOrigin
    if (settings.longFrames) {
      stopRecorders.push(
        observe('long-animation-frame', entries => {
          for (const entry of entries) {
            if (!isLongFrameEntry(entry)) continue
            const event = longFrameEvent(entry, { timeOrigin, thresholdMs: settings.longFrameMs })
            if (event !== undefined) push(event)
          }
        }),
      )
    }
    if (settings.slowRequests) {
      stopRecorders.push(
        observe('resource', entries => {
          for (const entry of entries) {
            if (!isResourceEntry(entry)) continue
            const event = slowRequestEvent(entry, { timeOrigin, thresholdMs: settings.slowRequestMs })
            if (event !== undefined) push(event)
          }
        }),
      )
    }
    if (settings.frameChurn) {
      raf.install(view)
      const onInput = (): void => {
        lastInputAt = Date.now()
      }
      for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) view.addEventListener(type, onInput, { capture: true, passive: true })
      const timer = view.setInterval(sampleChurn, CHURN_EVERY_MS)
      stopRecorders.push(() => {
        view.clearInterval(timer)
        stopSample?.()
        stopSample = undefined
        for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) view.removeEventListener(type, onInput, { capture: true })
      })
    }
    const flushTimer = view.setInterval(flush, FLUSH_EVERY_MS)
    const onHide = (): void => {
      if (!visible()) flush()
    }
    document.addEventListener('visibilitychange', onHide)
    stopRecorders.push(() => {
      view.clearInterval(flushTimer)
      document.removeEventListener('visibilitychange', onHide)
    })
  }

  // Settings arrive after the client loads and change live; re-install only when a value the recorders read changed.
  let applied = ''
  const reconcile = (): void => {
    const next = JSON.stringify(env.settings())
    if (next === applied) return
    applied = next
    install()
  }
  reconcile()
  const unsubscribe = env.subscribeSettings(reconcile)
  return () => {
    unsubscribe()
    for (const stop of stopRecorders) stop()
    stopRecorders = []
    flush()
  }
}

/** The browser recorders: entry readers, the redraw sample's tallies, and `start`, which installs them. */
export class FrontendRecorder {
  static readonly MAX_EVENTS_PER_MINUTE = MAX_EVENTS_PER_MINUTE
  static readonly pathOf = pathOf
  static readonly pagePath = pagePath
  static readonly longFrameEvent = longFrameEvent
  static readonly slowRequestEvent = slowRequestEvent
  static readonly describeElement = describeElement
  static readonly repaintingAnimations = repaintingAnimations
  static readonly tallyMutations = tallyMutations
  static readonly isChurn = isChurn
  static readonly startRecorder = startRecorder
}
