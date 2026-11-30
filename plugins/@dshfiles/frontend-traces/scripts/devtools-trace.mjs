#!/usr/bin/env node
// Attribute a Chrome DevTools Performance trace of the DSH tab to plugins and source files.
//
//   node plugins/@dshfiles/frontend-traces/scripts/devtools-trace.mjs Trace-20261130T175416.json.gz
//   node plugins/@dshfiles/frontend-traces/scripts/devtools-trace.mjs trace.json --window 2.5:14.5 --window 14.5:18
//   ... --offline   # no bundle reads: owners from bundle URLs only
//
// Prints, for the busiest renderer main thread: busy time per second, long tasks, what the main thread did (native
// events), and from the CPU profile the self and inclusive time by owner (plugin, shell, extension) and by source
// function. Times are seconds from the start of the recording. The first long task often is the profiler starting
// (CpuProfiler::StartProfiling): it is flagged, not counted as the page's.
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { BundlePositions, BundleResolver } from './bundle-map.mjs'

const loadTrace = file => {
  const raw = readFileSync(file)
  const text = (file.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8')
  const parsed = JSON.parse(text)
  return { events: Array.isArray(parsed) ? parsed : parsed.traceEvents, metadata: Array.isArray(parsed) ? {} : (parsed.metadata ?? {}) }
}

const mainThread = events => {
  const names = new Map()
  for (const event of events) if (event.ph === 'M' && event.name === 'thread_name') names.set(`${event.pid}:${event.tid}`, event.args?.name)
  const busy = new Map()
  for (const event of events) {
    if (event.name !== 'RunTask' || event.dur === undefined) continue
    const key = `${event.pid}:${event.tid}`
    if (names.get(key) === 'CrRendererMain') busy.set(key, (busy.get(key) ?? 0) + event.dur)
  }
  const [key] = [...busy].sort((a, b) => b[1] - a[1])[0] ?? []
  if (key === undefined) throw new Error('No renderer main thread in this trace: record it from the DSH tab with the Performance panel.')
  const [pid, tid] = key.split(':').map(Number)
  return { pid, tid }
}

/** The CPU profile of one renderer: nodes, parents, and each sample's node with its start and duration (µs). */
const cpuProfile = (events, pid) => {
  const nodes = new Map()
  const parent = new Map()
  const samples = []
  const deltas = []
  let start
  for (const event of events) {
    if (event.pid !== pid) continue
    if (event.name === 'Profile') start ??= event.args?.data?.startTime
    if (event.name !== 'ProfileChunk') continue
    const data = event.args?.data ?? {}
    for (const node of data.cpuProfile?.nodes ?? []) {
      nodes.set(node.id, node)
      if (node.parent !== undefined) parent.set(node.id, node.parent)
      for (const child of node.children ?? []) parent.set(child, node.id)
    }
    samples.push(...(data.cpuProfile?.samples ?? []))
    deltas.push(...(data.timeDeltas ?? []))
  }
  const timed = []
  let at = start ?? 0
  for (let index = 0; index < samples.length; index += 1) {
    at += deltas[index] ?? 0
    timed.push({ node: samples[index], at })
  }
  for (let index = 0; index < timed.length; index += 1) timed[index].dur = index + 1 < timed.length ? timed[index + 1].at - timed[index].at : 0
  return { nodes, parent, samples: timed }
}

const top = (map, count) => [...map].sort((a, b) => b[1] - a[1]).slice(0, count)
const ms = us => `${Math.round(us / 1000)} ms`

const analyze = async ({ events, metadata }, resolver, windows) => {
  const { pid, tid } = mainThread(events)
  const onMain = events.filter(event => event.pid === pid && event.tid === tid)
  const t0 = metadata.modifications?.initialBreadcrumb?.window?.min ?? Math.min(...onMain.filter(event => event.ts > 0).map(event => event.ts))
  const seconds = us => (us - t0) / 1e6
  const out = []
  const tasks = onMain.filter(event => event.name === 'RunTask' && event.dur !== undefined)
  const busy = new Map()
  for (const task of tasks) busy.set(Math.floor(seconds(task.ts)), (busy.get(Math.floor(seconds(task.ts))) ?? 0) + task.dur)
  out.push(
    '# DevTools trace of the DSH tab',
    '',
    `Main thread busy per second (ms): ${[...busy]
      .sort((a, b) => a[0] - b[0])
      .map(([second, dur]) => `${second}s:${Math.round(dur / 1000)}`)
      .join(' ')}`,
    '',
  )
  const profilerStart = onMain.find(event => event.name === 'CpuProfiler::StartProfiling')
  out.push('## Long tasks (> 50 ms)')
  for (const task of tasks.filter(task => task.dur > 50_000).sort((a, b) => a.ts - b.ts)) {
    const isProfiler = profilerStart !== undefined && profilerStart.ts >= task.ts && profilerStart.ts <= task.ts + task.dur
    out.push(`- ${seconds(task.ts).toFixed(2)}s ${ms(task.dur)}${isProfiler ? '  (the profiler starting: not the page)' : ''}`)
  }
  const inputs = onMain.filter(
    event => event.name === 'EventTiming' && event.ph === 'b' && ['click', 'keydown', 'pointerdown'].includes(event.args?.data?.type),
  )
  if (inputs.length > 0)
    out.push(
      '',
      `Inputs: ${inputs.map(event => `${seconds(event.ts).toFixed(2)}s ${event.args.data.type} (${Math.round(event.args.data.duration ?? 0)} ms)`).join(', ')}`,
    )

  const profile = cpuProfile(events, pid)
  const cache = new Map()
  const ownerOf = async id => {
    if (cache.has(id)) return cache.get(id)
    const frame = profile.nodes.get(id)?.callFrame ?? {}
    let label
    if (frame.url === undefined || frame.url === '') label = { owner: `(${frame.functionName || 'native'})`, fn: null }
    else {
      const resolved = await resolver.resolve(frame.url, { line: frame.lineNumber ?? 0, column: frame.columnNumber ?? 0, functionName: frame.functionName })
      label = {
        owner: resolved.owner,
        fn: resolved.source === null ? null : `${resolved.owner} ${resolved.source}:${resolved.line} [${frame.functionName || resolved.name || 'anonymous'}]`,
      }
    }
    cache.set(id, label)
    return label
  }
  const durations = new Map()
  for (const event of onMain) if (event.ph === 'X' && event.name !== 'RunTask') durations.set(event.name, (durations.get(event.name) ?? 0) + (event.dur ?? 0))

  for (const [from, to] of windows) {
    const inWindow = profile.samples.filter(sample => seconds(sample.at) >= from && seconds(sample.at) < to)
    const self = new Map()
    const inclusive = new Map()
    const functions = new Map()
    let total = 0
    for (const sample of inWindow) {
      total += sample.dur
      const leaf = await ownerOf(sample.node)
      self.set(leaf.owner, (self.get(leaf.owner) ?? 0) + sample.dur)
      const owners = new Set()
      const fns = new Set()
      for (let id = sample.node; id !== undefined; id = profile.parent.get(id)) {
        const label = await ownerOf(id)
        owners.add(label.owner)
        if (label.fn !== null) fns.add(label.fn)
      }
      for (const owner of owners) inclusive.set(owner, (inclusive.get(owner) ?? 0) + sample.dur)
      for (const fn of fns) functions.set(fn, (functions.get(fn) ?? 0) + sample.dur)
    }
    out.push('', `## CPU ${from}s → ${to}s (${ms(total)} sampled)`, '', 'Self time by owner:')
    for (const [owner, dur] of top(self, 14)) out.push(`- ${ms(dur)} ${owner}`)
    out.push('', 'Inclusive time by owner (plugins, shell, extensions):')
    for (const [owner, dur] of top(inclusive, 14)) if (!owner.startsWith('(')) out.push(`- ${ms(dur)} ${owner}`)
    out.push('', 'Inclusive time by source function:')
    for (const [fn, dur] of top(functions, 20)) out.push(`- ${ms(dur)} ${fn}`)
  }
  out.push('', '## What the main thread did (native events, whole trace)')
  for (const [name, dur] of top(durations, 15)) out.push(`- ${ms(dur)} ${name}`)
  out.push(
    '',
    "(idle) is free time; (program) is the browser's own work (style, layout, paint, GC) outside JavaScript. 60 FireAnimationFrame per second while idle means something animates from JavaScript.",
  )
  return out.join('\n')
}

const main = async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { window: { type: 'string', multiple: true }, offline: { type: 'boolean', default: false } },
  })
  if (positionals.length !== 1) {
    console.log('Usage: devtools-trace.mjs <trace.json[.gz]> [--window FROM:TO ...] [--offline]')
    process.exit(2)
  }
  const trace = loadTrace(positionals[0])
  const windows = (values.window ?? ['0:100000']).map(window => window.split(':').map(Number))
  let resolver
  try {
    resolver = new BundleResolver({ dsh: values.offline ? undefined : await BundlePositions.liveDsh(), offline: values.offline })
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : error} Falling back to --offline.`)
    resolver = new BundleResolver({ dsh: undefined, offline: true })
  }
  const report = await analyze(trace, resolver, windows)
  if (resolver.shifted()) {
    console.log(
      `WARNING: ${resolver.nameChecks.missed} of ${resolver.nameChecks.checked} recorded function names are not at their recorded position in the bundles DSH serves now: a plugin was rebuilt since this trace, so the plugin and source attribution below is WRONG for it. Owners such as the shell, extensions and native work stay right. Rebuild the plugins at the trace's commit, or record a new trace.\n`,
    )
  }
  console.log(report)
  if (resolver.failures.size > 0)
    console.log(
      `\nNote: ${resolver.failures.size} bundle(s) could not be read (${[...resolver.failures.values()][0]}); a plugin rebuilt since the trace moves its positions.`,
    )
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}

/** A DevTools Performance trace of the DSH tab: loading, its main thread and CPU profile, and the attribution. */
export class DevtoolsTrace {
  static loadTrace = loadTrace
  static mainThread = mainThread
  static cpuProfile = cpuProfile
  static analyze = analyze
}
