#!/usr/bin/env node
// What made the DSH browser slow around a time, from the frontend-traces journal.
//
//   node plugins/@dshfiles/frontend-traces/scripts/report.mjs --at 18:02            # 5 min before to 2 min after, today
//   node plugins/@dshfiles/frontend-traces/scripts/report.mjs --at 18:02 --date 2026-11-30 --before 10 --after 5
//   node plugins/@dshfiles/frontend-traces/scripts/report.mjs --from 2026-11-30T17:55:00+01:00 --to 2026-11-30T18:05:00+01:00
//   ... --offline   # no bundle reads: plugins from the bundle URL only, no source files
//   ... --json      # the resolved events instead of the text report
//
// Reads the day files directly (no Host call), so it works while DSH is still sluggish. Script positions are mapped to
// a plugin and a source file through the bundles the running DSH serves (see bundle-map.mjs).
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { BundlePositions, BundleResolver } from './bundle-map.mjs'

const DAY_MS = 86_400_000

/** "18:02" or "18:02:30" on `date` (local), or any string Date.parse reads. */
const parseTime = (value, date) => {
  const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/u.exec(value)
  if (clock === null) {
    const parsed = Date.parse(value)
    if (!Number.isFinite(parsed)) throw new Error(`"${value}" is not a time: use HH:MM, or ISO 8601 with an offset.`)
    return parsed
  }
  const day = date === undefined ? new Date() : new Date(`${date}T00:00:00`)
  day.setHours(Number(clock[1]), Number(clock[2]), Number(clock[3] ?? 0), 0)
  return day.getTime()
}

const readJournal = (directory, fromMs, toMs) => {
  const entries = []
  for (let day = Math.floor((fromMs - 60_000) / DAY_MS) * DAY_MS; day <= toMs; day += DAY_MS) {
    const file = join(directory, `journal-${new Date(day).toISOString().slice(0, 10)}.jsonl`)
    if (!existsSync(file)) continue
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.trim() === '') continue
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        continue
      }
      const events = (entry.events ?? []).filter(event => event.at >= fromMs && event.at <= toMs)
      if (events.length > 0) entries.push({ ...entry, events })
    }
  }
  return entries
}

/** "at fn (url:line:col)" or "at url:line:col" → { url, line, column, fn } (1-based as Chrome prints). */
const parseStackFrame = frame => {
  const match = /^at (?:(.*?) \()?(.+):(\d+):(\d+)\)?$/u.exec(frame.trim())
  if (match === null) return undefined
  return { fn: match[1] ?? '', url: match[2], line: Number(match[3]), column: Number(match[4]) }
}

const time = ms => new Date(ms).toLocaleTimeString('fr-FR', { hour12: false })
const ms = value => `${Math.round(value)} ms`
const where = resolved => [resolved.owner, resolved.source === null ? null : `${resolved.source}:${resolved.line}`].filter(Boolean).join(' ')

/** A first reading of one batch's machine: pressure is load per core; the busiest process that is not this browser or DSH. */
const machineReading = machine => {
  if (machine === null || machine === undefined) return { pressure: null, text: 'machine: not recorded' }
  const pressure = machine.loadAverage1m === null ? null : machine.loadAverage1m / Math.max(1, machine.cpuCount)
  const top = machine.topProcesses
    .slice(0, 4)
    .map(process => `${process.name} ${Math.round(process.cpuPercent)}%`)
    .join(', ')
  const load = machine.loadAverage1m === null ? 'load n/a' : `load ${machine.loadAverage1m} on ${machine.cpuCount} cores`
  return { pressure, text: `${load}, ${Math.round((machine.memoryFreeMb / 1024) * 10) / 10} GB free; busiest: ${top || 'unknown'}` }
}

const resolveEntries = async (entries, resolver) => {
  const resolved = []
  for (const entry of entries) {
    for (const event of entry.events) {
      const base = { ...event, tab: entry.page.tab, path: entry.page.path, machine: entry.machine }
      if (event.kind === 'long-frame') {
        const scripts = []
        for (const script of event.scripts)
          scripts.push({ ...script, where: await resolver.resolve(script.sourceUrl, { charPosition: script.charPosition, functionName: script.functionName }) })
        resolved.push({ ...base, scripts })
      } else if (event.kind === 'frame-churn') {
        const rafCallers = []
        for (const caller of event.rafCallers) {
          const frame = parseStackFrame(caller.frame)
          rafCallers.push({
            ...caller,
            where:
              frame === undefined
                ? { owner: caller.frame, source: null, line: null }
                : await resolver.resolve(frame.url, { line: frame.line - 1, column: frame.column - 1, functionName: frame.fn.split(' ').at(-1) }),
          })
        }
        resolved.push({ ...base, rafCallers })
      } else resolved.push(base)
    }
  }
  return resolved.sort((left, right) => left.at - right.at)
}

const formatReport = ({ fromMs, toMs, events, journal }) => {
  const lines = [`# Browser slowness ${time(fromMs)} → ${time(toMs)} (${new Date(fromMs).toISOString().slice(0, 10)})`, '']
  if (events.length === 0) {
    lines.push(
      `Nothing recorded in this window (journal: ${journal}). Check that the frontend-traces plugin is enabled, that a DSH tab was visible, and widen the window with --before/--after.`,
    )
    return lines.join('\n')
  }
  const frames = events.filter(event => event.kind === 'long-frame')
  const requests = events.filter(event => event.kind === 'slow-request')
  const churn = events.filter(event => event.kind === 'frame-churn')

  // The machine, per minute, so a saturated laptop is the first thing the reader sees.
  lines.push('## Machine')
  const minutes = new Map()
  for (const event of events) {
    const minute = Math.floor(event.at / 60_000)
    if (!minutes.has(minute) && event.machine) minutes.set(minute, event.machine)
  }
  let worst = 0
  for (const [minute, machine] of minutes) {
    const reading = machineReading(machine)
    worst = Math.max(worst, reading.pressure ?? 0)
    lines.push(`- ${time(minute * 60_000)} ${reading.text}${(reading.pressure ?? 0) >= 1.5 ? '  ⚠ saturated' : ''}`)
  }
  lines.push('')

  // Where the page's own time went, by plugin and by function.
  const byOwner = new Map()
  const bySource = new Map()
  let scriptMs = 0
  let renderMs = 0
  let frameMs = 0
  for (const frame of frames) {
    frameMs += frame.durationMs
    renderMs += frame.renderMs
    for (const script of frame.scripts) {
      scriptMs += script.durationMs
      const owner = script.where.owner
      byOwner.set(owner, (byOwner.get(owner) ?? 0) + script.durationMs)
      const key = `${where(script.where)} ${script.functionName || script.where.name || '(anonymous)'} ← ${script.invoker}`
      const current = bySource.get(key) ?? { ms: 0, count: 0, forced: 0 }
      bySource.set(key, { ms: current.ms + script.durationMs, count: current.count + 1, forced: current.forced + script.forcedLayoutMs })
    }
  }
  lines.push(
    `## Long frames: ${frames.length}, ${ms(frameMs)} in total (scripts ${ms(scriptMs)}, rendering ${ms(renderMs)}, other ${ms(Math.max(0, frameMs - scriptMs - renderMs))})`,
  )
  if (frames.length > 0) {
    lines.push('', 'By owner (script time):')
    for (const [owner, total] of [...byOwner].sort((a, b) => b[1] - a[1]).slice(0, 10)) lines.push(`- ${owner}: ${ms(total)}`)
    lines.push('', 'By function:')
    for (const [key, value] of [...bySource].sort((a, b) => b[1].ms - a[1].ms).slice(0, 12))
      lines.push(`- ${ms(value.ms)} ×${value.count}${value.forced > 0 ? ` (forced layout ${ms(value.forced)})` : ''}  ${key}`)
    lines.push('', 'Slowest frames:')
    for (const frame of [...frames].sort((a, b) => b.durationMs - a.durationMs).slice(0, 8)) {
      const top = frame.scripts[0]
      lines.push(
        `- ${time(frame.at)} ${ms(frame.durationMs)} (blocking ${ms(frame.blockingMs)}, render ${ms(frame.renderMs)}${frame.input ? ', during input' : ''})${top === undefined ? ' — no script ≥ 5 ms: rendering or a starved browser' : ` — ${where(top.where)} ${top.functionName} ${ms(top.durationMs)}`}`,
      )
    }
  }
  lines.push('')

  lines.push(`## Slow requests: ${requests.length}`)
  for (const request of [...requests].sort((a, b) => b.durationMs - a.durationMs).slice(0, 12)) {
    const side = request.queuedMs > request.serverMs ? 'browser queue' : 'server (look for a Host stall: traces_search operation "host event-loop stall")'
    lines.push(
      `- ${time(request.at)} ${request.path} ${ms(request.durationMs)}: queue ${ms(request.queuedMs)}, server ${ms(request.serverMs)}, download ${ms(request.downloadMs)} → ${side}`,
    )
  }
  lines.push('')

  lines.push(`## Idle redraw loops: ${churn.length}`)
  for (const sample of churn) {
    lines.push(
      `- ${time(sample.at)} style writes ${sample.styleWritesPerSecond}/s, frame requests ${sample.rafCallsPerSecond}/s, DOM writes ${sample.domWritesPerSecond}/s, ${sample.runningAnimations} running animations`,
    )
    for (const target of sample.writeTargets.slice(0, 3)) lines.push(`  - restyled: ${target.target} ×${target.writes}`)
    for (const caller of sample.rafCallers.slice(0, 3)) lines.push(`  - frames requested by: ${where(caller.where)} ×${caller.calls}`)
    for (const animation of sample.repaintingAnimations)
      lines.push(`  - repainting animation ${animation.name || '(unnamed)'} on ${animation.target}: ${animation.properties}`)
  }
  lines.push('')

  lines.push('## First reading')
  if (worst >= 1.5)
    lines.push(
      `- The machine was saturated (load ${Math.round(worst * 10) / 10}× the cores): frames without a heavy script are the browser waiting for CPU. Start with the busiest processes above.`,
    )
  if (scriptMs > renderMs && byOwner.size > 0)
    lines.push(`- Page code dominates: ${[...byOwner].sort((a, b) => b[1] - a[1])[0][0]} first. Open the functions listed above.`)
  if (renderMs > scriptMs && frames.length > 0)
    lines.push('- Rendering dominates (style, layout, paint): look for a large DOM or a layout forced in a loop; a DevTools trace names the elements.')
  if (requests.some(request => request.queuedMs > request.serverMs))
    lines.push('- Requests waited in the browser queue: too many in flight at once (six per origin over HTTP/1.1).')
  if (requests.some(request => request.serverMs >= request.queuedMs)) lines.push('- Requests waited on the server: check the Host traces in the same window.')
  if (churn.length > 0) lines.push('- The idle page kept redrawing: fix the restyled element or the frame requester above (the 2026-11-30 ShimmerText case).')
  return lines.join('\n')
}

const main = async () => {
  const { values } = parseArgs({
    options: {
      at: { type: 'string' },
      date: { type: 'string' },
      before: { type: 'string', default: '5' },
      after: { type: 'string', default: '2' },
      from: { type: 'string' },
      to: { type: 'string' },
      journal: { type: 'string' },
      offline: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  if (values.help || (values.at === undefined && values.from === undefined)) {
    console.log('Usage: report.mjs --at HH:MM [--date YYYY-MM-DD] [--before 5] [--after 2] | --from <time> --to <time>  [--offline] [--json] [--journal <dir>]')
    process.exit(values.help ? 0 : 2)
  }
  const at = values.at === undefined ? undefined : parseTime(values.at, values.date)
  const fromMs = values.from === undefined ? at - Number(values.before) * 60_000 : parseTime(values.from, values.date)
  const toMs = values.to === undefined ? (at ?? fromMs) + Number(values.after) * 60_000 : parseTime(values.to, values.date)
  const journal = values.journal ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'frontend-traces')
  const entries = readJournal(journal, fromMs, toMs)
  let resolver
  try {
    resolver = new BundleResolver({ dsh: values.offline ? undefined : await BundlePositions.liveDsh(), offline: values.offline })
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : error} Falling back to --offline.`)
    resolver = new BundleResolver({ dsh: undefined, offline: true })
  }
  const events = await resolveEntries(entries, resolver)
  const urls = new Set(events.flatMap(event => (event.scripts ?? []).map(script => script.sourceUrl)).filter(url => url.includes('/plugins/??')))
  const stale = []
  for (const url of urls) if (await resolver.stale(url)) stale.push(url)
  if (values.json) {
    console.log(JSON.stringify({ fromMs, toMs, journal, staleBundles: stale.length, events }, null, 1))
    return
  }
  if (resolver.shifted?.())
    console.log(
      `WARNING: ${resolver.nameChecks.missed} of ${resolver.nameChecks.checked} recorded function names are not at their position in the bundles served now: a plugin was rebuilt since, and its source lines below are wrong.\n`,
    )
  console.log(formatReport({ fromMs, toMs, events, journal }))
  if (stale.length > 0)
    console.log(`\nNote: ${stale.length} bundle revision(s) recorded here are no longer served (a plugin was rebuilt since): their source lines may be off.`)
  if (resolver.failures.size > 0) console.log(`\nNote: ${resolver.failures.size} bundle(s) could not be read: ${[...resolver.failures.values()][0]}`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}

/** The journal report: time parsing, the window read, resolution and formatting. */
export class SlowdownReport {
  static parseTime = parseTime
  static readJournal = readJournal
  static parseStackFrame = parseStackFrame
  static machineReading = machineReading
  static resolveEntries = resolveEntries
  static formatReport = formatReport
}
