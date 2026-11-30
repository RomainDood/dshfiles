// Map a position in a served DSH browser bundle to the plugin and the source file it came from.
//
// DSH serves plugin browser code as combined bundles: `/plugins/??@a/x/client.js,@b/y/client.js&rev=<hash>`, whose
// source map has one section per plugin, in URL order. A position is either a line and column (CPU profiles, stack
// frames) or a character offset (Long Animation Frames). Bundles and maps are read from the running DSH with the
// launch URL in ~/.dsh/runtime/web-url and cached under $TMPDIR; the URL and its token are never printed.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const B64 = Object.fromEntries([...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].map((char, index) => [char, index]))

/** One VLQ-encoded segment as its numbers. */
const decodeVlq = segment => {
  const values = []
  let value = 0
  let shift = 0
  for (const char of segment) {
    const digit = B64[char]
    if (digit === undefined) throw new Error(`Not a base64 VLQ digit: ${char}`)
    value += (digit & 31) << shift
    if (digit & 32) shift += 5
    else {
      values.push(value & 1 ? -(value >>> 1) : value >>> 1)
      value = 0
      shift = 0
    }
  }
  return values
}

/** A map's `mappings` as, per generated line, sorted [generatedColumn, sourceIndex, sourceLine, nameIndex?]. */
const decodeMappings = mappings => {
  const lines = []
  let source = 0
  let sourceLine = 0
  let sourceColumn = 0
  let name = 0
  for (const line of mappings.split(';')) {
    const segments = []
    let column = 0
    for (const segment of line.split(',')) {
      if (segment === '') continue
      const values = decodeVlq(segment)
      column += values[0]
      if (values.length >= 4) {
        source += values[1]
        sourceLine += values[2]
        sourceColumn += values[3]
        if (values.length >= 5) name += values[4]
        segments.push([column, source, sourceLine, values.length >= 5 ? name : -1])
      }
    }
    lines.push(segments)
  }
  return lines
}

/** The plugin ids a combined bundle URL lists, in section order; a single file URL lists one. */
const pluginsOfUrl = url => {
  const marker = url.indexOf('??')
  if (marker < 0) return []
  return url
    .slice(marker + 2)
    .split('&')[0]
    .split(',')
    .map(part => part.replace(/\/client\.js.*$/u, '').replace(/\.js$/u, ''))
}

/** What owns a URL that is not a plugin bundle: the shell, an extension, or the URL's file name. */
const ownerOfUrl = url => {
  if (url === '' || url === undefined) return '(native)'
  if (url.startsWith('chrome-extension://')) return `extension ${url.split('/')[2]}`
  if (/\/assets\/index-[^/]*\.js/u.test(url)) return 'shell (index.js)'
  if (/\/assets\/vendor-[^/]*\.js/u.test(url)) return 'shell (vendor.js)'
  if (url.includes('/plugins/??')) return undefined
  const plugin = /\/plugins\/([^?]+?)\/client\.js/u.exec(url)
  return plugin === null ? url.split('?')[0].split('/').slice(-2).join('/') : plugin[1]
}

/** A source path without the build's relative prefix; dependencies keep their package name. */
const cleanSource = source => {
  const pnpm = /node_modules\/\.pnpm\/[^/]+\/node_modules\/(.+)$/u.exec(source)
  if (pnpm !== null) return pnpm[1]
  return source.replace(/^(\.\.?\/)+/u, '').replace(/^\/+/u, '')
}

/** Line and column (0-based) of a character offset in a text. */
const lineColumnOf = (lineStarts, offset) => {
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (lineStarts[middle] <= offset) low = middle
    else high = middle - 1
  }
  return { line: low, column: offset - lineStarts[low] }
}

const lineStartsOf = text => {
  const starts = [0]
  for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) starts.push(index + 1)
  return starts
}

/** A parsed bundle map: resolves a generated position to { plugin, source, line, name }. */
export class BundleMap {
  constructor({ url, map, text }) {
    this.url = url
    this.plugins = pluginsOfUrl(url)
    this.sections = map.sections ?? [{ offset: { line: 0, column: 0 }, map }]
    this.decoded = new Map()
    this.text = text
    this.lineStarts = text === undefined ? undefined : lineStartsOf(text)
  }

  /**
   * Whether the bundle text at a position still defines `functionName` (the minified name a profile recorded). A
   * plugin rebuilt since the recording moves every later position, which this catches; null when it cannot tell.
   */
  definesAt(position, functionName) {
    if (this.text === undefined || this.lineStarts === undefined || functionName === undefined || functionName.length < 2) return null
    const offset = position.charPosition ?? (this.lineStarts[position.line] ?? Number.NaN) + position.column
    if (!Number.isFinite(offset) || offset < 0) return null
    const base = functionName.split('.').at(-1)
    return this.text.slice(Math.max(0, offset - 60), offset + base.length + 12).includes(base)
  }

  section(line, column) {
    let found = 0
    for (let index = 0; index < this.sections.length; index += 1) {
      const { line: startLine, column: startColumn } = this.sections[index].offset
      if (startLine < line || (startLine === line && startColumn <= column)) found = index
      else break
    }
    return found
  }

  /** `position` is { line, column } (0-based) or { charPosition }. */
  resolve(position) {
    let { line, column } = position
    if (position.charPosition !== undefined) {
      if (this.lineStarts === undefined || position.charPosition < 0) return { plugin: this.plugins[0] ?? '?', source: null, line: null, name: null }
      ;({ line, column } = lineColumnOf(this.lineStarts, position.charPosition))
    }
    const index = this.section(line, column)
    const plugin = this.plugins[index] ?? `section ${index}`
    const { offset, map } = this.sections[index]
    if (!this.decoded.has(index)) this.decoded.set(index, decodeMappings(map.mappings ?? ''))
    const lines = this.decoded.get(index)
    const localLine = line - offset.line
    const localColumn = localLine === 0 ? column - offset.column : column
    const segments = lines[localLine] ?? []
    let best
    for (const segment of segments) {
      if (segment[0] <= localColumn) best = segment
      else break
    }
    if (best === undefined) return { plugin, source: null, line: null, name: null }
    return {
      plugin,
      source: cleanSource(map.sources?.[best[1]] ?? '?'),
      line: best[2] + 1,
      name: best[3] >= 0 ? (map.names?.[best[3]] ?? null) : null,
    }
  }
}

const cacheDirectory = () => {
  const directory = join(tmpdir(), 'frontend-traces-bundles')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return directory
}

const cookieHeader = setCookies => setCookies.map(cookie => cookie.split(';')[0]).join('; ')

/** A same-origin reader of the running DSH, authenticated once through the launch URL. */
const liveDsh = async ({ webUrlFile = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'runtime', 'web-url') } = {}) => {
  if (!existsSync(webUrlFile)) throw new Error(`No running DSH launch URL at ${webUrlFile}: start DSH, or pass --offline to print raw positions.`)
  let next = readFileSync(webUrlFile, 'utf8').trim().split('\n')[0]
  const origin = new URL(next).origin
  let cookies = []
  for (let hop = 0; hop < 5 && next !== undefined; hop += 1) {
    const response = await fetch(next, { redirect: 'manual', headers: cookies.length > 0 ? { cookie: cookieHeader(cookies) } : {} })
    cookies = [...cookies, ...(response.headers.getSetCookie?.() ?? [])]
    const location = response.headers.get('location')
    next = response.status >= 300 && response.status < 400 && location !== null ? new URL(location, next).toString() : undefined
  }
  const get = async path => {
    const response = await fetch(new URL(path, `${origin}/`), { headers: { cookie: cookieHeader(cookies) } })
    if (!response.ok) throw new Error(`DSH answered ${response.status} for a bundle read; reopen DSH from its launch URL and retry.`)
    return response.text()
  }
  return { get }
}

/** Fetches, caches and parses the bundles positions point into. */
export class BundleResolver {
  constructor({ dsh, offline = false }) {
    this.dsh = dsh
    this.offline = offline
    this.maps = new Map()
    this.failures = new Map()
    this.currentIndex = undefined
    /** Cut-short URLs resolved against today's bundle: right unless a plugin in it was rebuilt since the trace. */
    this.completedFromIndex = new Set()
    /** Positions whose recorded function name was looked for at the position, and how many were not there. */
    this.nameChecks = { checked: 0, missed: 0 }
  }

  /** True when most recorded function names are not where the recording put them: the bundles changed since. */
  shifted() {
    return this.nameChecks.checked >= 5 && this.nameChecks.missed / this.nameChecks.checked > 0.3
  }

  async #index() {
    this.currentIndex ??= await this.dsh.get('').catch(() => '')
    return this.currentIndex
  }

  /**
   * A DevTools trace cuts URLs at 1,024 characters, which drops the end of a combined bundle's plugin list and its
   * revision. Such a URL is completed from the bundle URLs the page DSH serves now that start with it.
   */
  async #complete(url) {
    if (url.includes('&rev=')) return { url, current: true }
    const prefix = url.slice(url.indexOf('/plugins/') + 1)
    const served = [...(await this.#index()).matchAll(/(?:href=|src=|"url":)"(plugins\/\?\?[^"]*)"/gu)].map(match => match[1].replaceAll('&amp;', '&'))
    const full = served.find(candidate => candidate.startsWith(prefix))
    if (full === undefined) throw new Error('the bundle URL was cut short and no bundle served now starts with it')
    return { url: `${new URL(url).origin}/${full}`, current: false }
  }

  async #mapOf(url) {
    if (this.maps.has(url)) return this.maps.get(url)
    if (this.failures.has(url)) return undefined
    const pending = (async () => {
      const completed = await this.#complete(url)
      if (!completed.current) this.completedFromIndex.add(url)
      const relative = completed.url.replace(/^https?:\/\/[^/]+\//u, '')
      const key = createHash('sha1').update(relative).digest('hex')
      const directory = cacheDirectory()
      const textFile = join(directory, `${key}.js`)
      const mapFile = join(directory, `${key}.map`)
      if (!existsSync(textFile) || !existsSync(mapFile)) {
        const text = await this.dsh.get(relative)
        const mapUrl = /\/\/# sourceMappingURL=(\S+)\s*$/u.exec(text)?.[1]
        if (mapUrl === undefined) throw new Error('the bundle names no source map')
        // The map URL is relative to the bundle's directory, and its `??` list is a query string.
        const mapLocation = new URL(mapUrl, `http://x/${relative}`)
        const map = await this.dsh.get(mapLocation.pathname.slice(1) + mapLocation.search)
        writeFileSync(textFile, text, { mode: 0o600 })
        writeFileSync(mapFile, map, { mode: 0o600 })
      }
      return new BundleMap({ url: completed.url, map: JSON.parse(readFileSync(mapFile, 'utf8')), text: readFileSync(textFile, 'utf8') })
    })()
    try {
      const map = await pending
      this.maps.set(url, map)
      return map
    } catch (error) {
      this.failures.set(url, error instanceof Error ? error.message : String(error))
      return undefined
    }
  }

  /** Whether the page DSH serves now still loads this bundle revision; a rebuilt plugin moves every position. */
  async stale(url) {
    if (this.offline || !url.includes('&rev=')) return false
    await this.#index()
    const tail = url.slice(url.indexOf('/plugins/') + 1).replaceAll('&', '&amp;')
    return this.currentIndex !== '' && !this.currentIndex.includes(tail) && !this.currentIndex.includes(url.slice(url.indexOf('/plugins/') + 1))
  }

  /** { owner, source, line, name, note } for a URL plus { line, column } or { charPosition }. */
  async resolve(url, position) {
    const owner = ownerOfUrl(url)
    if (owner !== undefined) return { owner, source: null, line: null, name: null }
    if (this.offline) return { owner: pluginsOfUrl(url).length === 1 ? pluginsOfUrl(url)[0] : 'plugin bundle (offline)', source: null, line: null, name: null }
    const map = await this.#mapOf(url)
    if (map === undefined) return { owner: 'plugin bundle', source: null, line: null, name: null, note: this.failures.get(url) }
    const defines = map.definesAt(position, position.functionName)
    if (defines !== null) {
      this.nameChecks.checked += 1
      if (!defines) this.nameChecks.missed += 1
    }
    const resolved = map.resolve(position)
    return { owner: resolved.plugin, source: resolved.source, line: resolved.line, name: resolved.name }
  }
}

/** Positions in served DSH bundles: source map decoding, bundle URLs, and the authenticated reader of the running DSH. */
export class BundlePositions {
  static decodeVlq = decodeVlq
  static decodeMappings = decodeMappings
  static pluginsOfUrl = pluginsOfUrl
  static ownerOfUrl = ownerOfUrl
  static cleanSource = cleanSource
  static lineColumnOf = lineColumnOf
  static lineStartsOf = lineStartsOf
  static liveDsh = liveDsh
}
