#!/usr/bin/env node
// Website migrate compare: two websites in one window, half each, moving together. A scroll, a click, form typing or a change
// of page on one side is repeated on the other, and, when asked, on every other device that has the viewer open.
//
//   node website-migrate-compare.mjs <left address> [right address] [--port 4600] [--lan]
//   node website-migrate-compare.mjs --left https://staging.example.com --right https://www.example.com
//
// Each site is served through a small local proxy (left on port+1, right on port+2) that adds one script to every
// HTML page; the script tells the viewer what happened and does what the viewer asks. Nothing is stored unless asked
// for (a review file or a screenshot). Without --lan the viewer listens on this computer only.
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {
  buildBeforeAfterSliderHtml,
  compareRgba,
  decodePng,
  diffPngs,
  encodePng,
  formatFullPageReport,
  runFullPage,
  stitchSideBySidePng,
  stitchSideBySideRgba,
} from './full-page.mjs'

export {
  buildBeforeAfterSliderHtml,
  compareRgba,
  decodePng,
  diffPngs,
  encodePng,
  formatFullPageReport,
  runFullPage,
  stitchSideBySidePng,
  stitchSideBySideRgba,
}

export const USAGE = `Website migrate compare: two websites in one window, moving together.

  website-migrate-compare <left address> <right address> [--port 4600] [--lan]
  website-migrate-compare <one address>                  (same site at desktop and phone widths)
  website-migrate-compare <left> <right> --path /product --slider [--width 1440] [--json]

  --left, --right    the two sites (or one site alone for desktop vs phone width)
  --port             the viewer's port; the two sites use the next two (4600: 4601 and 4602)
  --lan              also answer other devices on this network, so a phone can follow
  --path <path>      one or more paths to open or compare (e.g. /product or /product:/platform)
  --map <file>       path mapping file (JSON or two-column CSV: left path, right path)
  --pages <file|url> page list file or sitemap address to review
  --review <file>    where verdicts and notes are saved (default: website-migrate-compare.review.json)
  --hide-banners     start with known cookie banners and pop-ups hidden
  --hide-selectors   extra CSS selectors to hide when banner hiding is on (comma-separated)
  --full-page        take full-page screenshots, side-by-side picture, diff and slider (uses Playwright)
  --slider           shorthand for --full-page that builds the interactive before/after HTML slider
  --embed            inline PNG images inside the before/after slider HTML so it stands alone as one file
  --width <px>       page width for --full-page / --slider screenshots (default: 1440)
  --json             print --full-page / --slider output as JSON for scripts and AI agents

The same values can stand in website-migrate-compare.config.json in the folder you start it from:
  {"left": "https://staging.example.com", "right": "https://www.example.com", "port": 4600}`

const NAMED_FLAGS = ['--left', '--right', '--port', '--path', '--map', '--pages', '--review', '--screenshots', '--hide-selectors', '--width']

/** What to run with: the command line first, then MIGRATE_COMPARE_* of the environment, then the config file. */
export function readOptions(argv, env = {}, config = {}) {
  const named = (name) => {
    const at = argv.indexOf(name)
    return at > -1 && argv[at + 1] && !argv[at + 1].startsWith('--') ? argv[at + 1] : undefined
  }
  // Addresses without a name count too, the left one first: PowerShell's npm drops the "--" before "--left".
  const bare = argv.filter((value, at) => /^https?:\/\//.test(value) && !NAMED_FLAGS.includes(argv[at - 1]))
  const leftRaw = named('--left') ?? bare[0] ?? env.MIGRATE_COMPARE_LEFT ?? config.left
  const rightExplicit = named('--right') ?? bare[1] ?? env.MIGRATE_COMPARE_RIGHT ?? config.right
  if (!leftRaw && rightExplicit) throw new Error('--left is needed when --right is given.')
  if (!leftRaw) throw new Error('At least one address is needed: two sites to compare, or one site for two widths.')
  const singleSite = !rightExplicit
  const rightRaw = rightExplicit ?? leftRaw

  const port = Number(named('--port') ?? env.MIGRATE_COMPARE_PORT ?? config.port ?? 4600)
  if (!Number.isInteger(port) || port < 1024 || port > 65533) {
    throw new Error(`--port must be a whole number from 1024 to 65533, not "${port}".`)
  }
  const lan = argv.includes('--lan') || env.MIGRATE_COMPARE_LAN === '1' || config.lan === true
  const mapFile = named('--map') ?? env.MIGRATE_COMPARE_MAP ?? config.map ?? null
  const pagesSource = named('--pages') ?? env.MIGRATE_COMPARE_PAGES ?? config.pages ?? null
  const reviewFile = named('--review') ?? env.MIGRATE_COMPARE_REVIEW ?? config.review ?? 'website-migrate-compare.review.json'
  const screenshotsDir = named('--screenshots') ?? env.MIGRATE_COMPARE_SCREENSHOTS ?? config.screenshots ?? 'screenshots'
  const hideBanners = argv.includes('--hide-banners') || env.MIGRATE_COMPARE_HIDE_BANNERS === '1' || config.hideBanners === true
  const rawSelectors = named('--hide-selectors') ?? env.MIGRATE_COMPARE_HIDE_SELECTORS ?? config.bannerSelectors ?? []
  const bannerSelectors = Array.isArray(rawSelectors)
    ? rawSelectors.map((s) => String(s).trim()).filter(Boolean)
    : String(rawSelectors).split(',').map((s) => s.trim()).filter(Boolean)
  const namedAll = (name) => {
    const out = []
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === name && argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[i + 1])
    }
    return out
  }
  const cliPaths = namedAll('--path')
  const rawPaths = cliPaths.length
    ? cliPaths
    : env.MIGRATE_COMPARE_PATH
      ? [env.MIGRATE_COMPARE_PATH]
      : Array.isArray(config.paths)
        ? config.paths
        : config.path
          ? [config.path]
          : []
  const slider = argv.includes('--slider') || env.MIGRATE_COMPARE_SLIDER === '1' || config.slider === true
  const embed = argv.includes('--embed') || env.MIGRATE_COMPARE_EMBED === '1' || config.embed === true
  const json = argv.includes('--json') || env.MIGRATE_COMPARE_JSON === '1' || config.json === true
  const fullPage = argv.includes('--full-page') || slider || env.MIGRATE_COMPARE_FULL_PAGE === '1' || config.fullPage === true
  const width = Number(named('--width') ?? env.MIGRATE_COMPARE_WIDTH ?? config.width ?? 1440)
  if (!Number.isInteger(width) || width < 200 || width > 7680) {
    throw new Error(`--width must be a whole number from 200 to 7680, not "${width}".`)
  }

  const site = (value, name) => {
    let address
    try { address = new URL(value) } catch { throw new Error(`${name}: "${value}" is not an address. Write it in full, such as https://www.example.com.`) }
    if (!/^https?:$/.test(address.protocol)) throw new Error(`${name}: only http and https addresses work, not "${value}".`)
    return address
  }
  return {
    left: site(leftRaw, '--left'),
    right: site(rightRaw, '--right'),
    singleSite,
    port,
    lan,
    paths: rawPaths.map(String),
    mapFile,
    pagesSource,
    reviewFile,
    screenshotsDir,
    hideBanners,
    bannerSelectors,
    fullPage,
    slider,
    embed,
    json,
    width,
  }
}

/** Turn a full URL or bare path into a clean "/..." path (keeping query and hash). */
export function normalizePath(input) {
  const trimmed = String(input ?? '').trim()
  if (!trimmed) return '/'
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      return (parsed.pathname || '/') + parsed.search + parsed.hash
    } catch {
      return '/'
    }
  }
  return trimmed.startsWith('/') ? trimmed : '/' + trimmed
}

function splitCsvRow(line) {
  const cells = []
  let current = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { current += '"'; i++ }
      else quoted = !quoted
    } else if ((ch === ',' || ch === '\t') && !quoted) {
      cells.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  cells.push(current.trim())
  return cells
}

/** Parse a JSON or two-column CSV path mapping into [{left, right}] pairs. */
export function parsePathMap(content) {
  const text = String(content ?? '').trim()
  if (!text) return []
  const pairs = []
  if (text.startsWith('{') || text.startsWith('[')) {
    const data = JSON.parse(text)
    if (Array.isArray(data)) {
      for (const entry of data) {
        if (Array.isArray(entry) && entry.length >= 2) {
          pairs.push({left: normalizePath(entry[0]), right: normalizePath(entry[1])})
        } else if (entry && typeof entry === 'object' && entry.left && entry.right) {
          pairs.push({left: normalizePath(entry.left), right: normalizePath(entry.right)})
        }
      }
    } else if (data && typeof data === 'object') {
      for (const [left, right] of Object.entries(data)) {
        if (typeof right === 'string') pairs.push({left: normalizePath(left), right: normalizePath(right)})
      }
    }
    return pairs
  }

  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line || line.startsWith('#')) continue
    const [a, b] = splitCsvRow(line)
    if (!a || !b) continue
    if (i === 0 && /^(left|old|source|staging)$/i.test(a) && /^(right|new|target|prod|production)$/i.test(b)) continue
    pairs.push({left: normalizePath(a), right: normalizePath(b)})
  }
  return pairs
}

function splitPathParts(fullPath) {
  const norm = normalizePath(fullPath)
  const hashAt = norm.indexOf('#')
  const withoutHash = hashAt > -1 ? norm.slice(0, hashAt) : norm
  const hash = hashAt > -1 ? norm.slice(hashAt) : ''
  const queryAt = withoutHash.indexOf('?')
  const pathname = queryAt > -1 ? withoutHash.slice(0, queryAt) : withoutHash
  const search = queryAt > -1 ? withoutHash.slice(queryAt) : ''
  return {norm, pathname, search, hash}
}

/** Look up the matching path on the other side; unmapped paths open under the same path. */
export function mappedPath(pairs, fromSide, rawPath) {
  const {norm, pathname, search, hash} = splitPathParts(rawPath)
  if (!Array.isArray(pairs) || !pairs.length) return norm
  const from = fromSide === 'right' ? 'right' : 'left'
  const to = from === 'left' ? 'right' : 'left'

  const exact = pairs.find((pair) => pair[from] === norm)
  if (exact) return exact[to]

  const withQuery = search ? pairs.find((pair) => pair[from] === pathname + search) : null
  if (withQuery) return withQuery[to] + hash

  const byPathname = pairs.find((pair) => pair[from] === pathname)
  if (byPathname) {
    const target = byPathname[to]
    if (target.includes('#')) return target
    if (target.includes('?')) return target + hash
    return target + search + hash
  }
  return norm
}

/** Parse --path values (such as "/product", "/product,/pricing", or "/product:/platform") into [{left, right}] pairs. */
export function parseCliPaths(values, mapPairs = []) {
  const items = []
  const seen = new Set()
  for (const entry of values || []) {
    for (const token of String(entry ?? '').split(',')) {
      const trimmed = token.trim()
      if (!trimmed) continue
      const arrowIdx = trimmed.indexOf('->')
      let leftRaw = trimmed
      let rightRaw = null
      if (arrowIdx > 0) {
        leftRaw = trimmed.slice(0, arrowIdx).trim()
        rightRaw = trimmed.slice(arrowIdx + 2).trim()
      } else {
        const colonMatch = /^(https?:\/\/[^:]+(?::\d+)?\/[^:]*|\/[^:]*|[^:/]+):(\/(?!\/).*|https?:\/\/.+)$/.exec(trimmed)
        if (colonMatch) {
          leftRaw = colonMatch[1].trim()
          rightRaw = colonMatch[2].trim()
        }
      }
      const left = normalizePath(leftRaw)
      const right = rightRaw ? normalizePath(rightRaw) : mappedPath(mapPairs, 'left', left)
      const key = `${left}\0${right}`
      if (!seen.has(key)) {
        seen.add(key)
        items.push({left, right})
      }
    }
  }
  return items
}

/** Parse a pasted list of paths, a CSV of pairs, or a sitemap XML string into [{left, right}]. */
export function parsePageList(text, mapPairs = []) {
  const raw = String(text ?? '').trim()
  if (!raw) return []
  const items = []
  const seen = new Set()
  const add = (leftRaw, rightRaw = null) => {
    const left = normalizePath(leftRaw)
    const right = rightRaw ? normalizePath(rightRaw) : mappedPath(mapPairs, 'left', left)
    const key = `${left}\0${right}`
    if (seen.has(key)) return
    seen.add(key)
    items.push({left, right})
  }

  if (/<loc>\s*[^<]+\s*<\/loc>/i.test(raw)) {
    const regex = /<loc>\s*([^<]+?)\s*<\/loc>/gi
    let match
    while ((match = regex.exec(raw)) !== null) {
      const loc = match[1].trim().replace(/&amp;/g, '&')
      if (!/\.xml(\?|$)/i.test(loc)) add(loc)
    }
    if (items.length) return items
  }

  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line || line.startsWith('#')) continue
    const cells = splitCsvRow(line)
    if (i === 0 && /^(left|path|url|page)$/i.test(cells[0])) continue
    if (cells.length >= 2 && cells[0] && cells[1]) add(cells[0], cells[1])
    else if (cells[0]) add(cells[0])
  }
  return items
}

function csvCell(value) {
  const text = String(value ?? '')
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** Export review rows as CSV. */
export function exportReviewCsv(items, mapPairs = []) {
  const rows = [['left', 'right', 'verdict', 'left_status', 'right_status', 'note', 'screenshots']]
  for (const item of items || []) {
    const left = normalizePath(item.left)
    const right = item.right ? normalizePath(item.right) : mappedPath(mapPairs, 'left', left)
    rows.push([
      left,
      right,
      item.verdict || '',
      item.leftStatus || '',
      item.rightStatus || '',
      item.note || '',
      Array.isArray(item.screenshots) ? item.screenshots.join('; ') : '',
    ])
  }
  return rows.map((row) => row.map(csvCell).join(',')).join('\n') + '\n'
}

function mdCell(value) {
  return String(value ?? '').replaceAll('|', '\\|').replace(/\r?\n/g, ' ').trim()
}

/** Export review rows as a GitHub-flavored Markdown table. */
export function exportReviewMarkdown(items, mapPairs = []) {
  const lines = [
    '| Left | Right | Verdict | Left status | Right status | Note | Screenshots |',
    '|---|---|---|---|---|---|---|',
  ]
  for (const item of items || []) {
    const left = normalizePath(item.left)
    const right = item.right ? normalizePath(item.right) : mappedPath(mapPairs, 'left', left)
    const shots = Array.isArray(item.screenshots) && item.screenshots.length ? item.screenshots.join(', ') : ''
    lines.push(`| ${mdCell(left)} | ${mdCell(right)} | ${mdCell(item.verdict)} | ${mdCell(item.leftStatus)} | ${mdCell(item.rightStatus)} | ${mdCell(item.note)} | ${mdCell(shots)} |`)
  }
  return lines.join('\n') + '\n'
}

/** Safe screenshot file name from page path, width and timestamp. */
export function screenshotFilename(pagePath, widthLabel, now = new Date()) {
  const cleanPath = normalizePath(pagePath).replace(/^\/+/, '').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'home'
  const cleanWidth = String(widthLabel || 'fit').replace(/[^a-zA-Z0-9_-]+/g, '') || 'fit'
  const stamp = now.toISOString().replace(/\.\d+Z$/, '').replaceAll(':', '-')
  return `${cleanPath}_${cleanWidth}_${stamp}.png`
}

export const DEFAULT_BANNER_SELECTORS = [
  '#onetrust-consent-sdk',
  '.onetrust-pc-dark-filter',
  '#CybotCookiebotDialog',
  '#CybotCookiebotDialogBodyUnderlay',
  '.cc-window',
  '.cc-revoke',
  '#cookie-law-info-bar',
  '.cli-modal-backdrop',
  '.cky-consent-container',
  '.cky-overlay',
  '#usercentrics-root',
  '[data-testid="uc-app-container"]',
  '.osano-cm-window',
  '.osano-cm-dialog',
  '#hs-eu-cookie-confirmation',
  '#didomi-host',
  '.didomi-popup-backdrop',
  '#qc-cmp2-container',
  '.truste_box_overlay',
  '.truste_overlay',
  '[id*="cookie-banner" i]',
  '[class*="cookie-banner" i]',
  '[id*="cookie-consent" i]',
  '[class*="cookie-consent" i]',
  '[aria-label*="cookie" i][role="dialog"]',
  '[aria-label*="consent" i][role="dialog"]',
  '#hubspot-messages-iframe-container',
  '.intercom-lightweight-app',
  '#intercom-container',
  '#drift-frame-controller',
  '#drift-widget-container',
  '.crisp-client',
  '.klaviyo-form',
]

/** Build CSS that hides known cookie banners and pop-ups plus any custom selectors (one rule each so one bad selector cannot break the rest). */
export function bannerCss(extraSelectors = []) {
  const all = [...DEFAULT_BANNER_SELECTORS, ...(extraSelectors || [])]
    .map((s) => String(s).trim())
    .filter((s) => s && !/[{}]/.test(s))
  return [...new Set(all)]
    .map((selector) => `${selector} { display: none !important; visibility: hidden !important; pointer-events: none !important; }`)
    .join('\n')
}

/** Human-readable HTTP status mark: "200", "404", or "301 -> /target (200)". */
export function formatStatus({status, redirectStatus, redirectedTo} = {}) {
  if (redirectStatus && redirectedTo) {
    return status && status !== redirectStatus
      ? `${redirectStatus} → ${redirectedTo} (${status})`
      : `${redirectStatus} → ${redirectedTo}`
  }
  return status ? String(status) : ''
}

/** Position and size difference between matching elements on the left and right sides. */
export function measureDiff(leftRect, rightRect) {
  const round = (n) => Math.round(Number(n) || 0)
  const l = {x: round(leftRect?.x), y: round(leftRect?.y), width: round(leftRect?.width), height: round(leftRect?.height)}
  const r = {x: round(rightRect?.x), y: round(rightRect?.y), width: round(rightRect?.width), height: round(rightRect?.height)}
  return {
    left: l,
    right: r,
    dx: r.x - l.x,
    dy: r.y - l.y,
    dw: r.width - l.width,
    dh: r.height - l.height,
  }
}

const UNSAFE_INPUT_TYPES = new Set(['password', 'hidden', 'submit', 'reset', 'button', 'image', 'file'])
const UNSAFE_FIELD_NAMES = /pass(word|wd|code)?|pwd|secret|token|api[-_]?key|cvv|cvc|card[-_]?num/i

/** True only for safe text/choice fields; never a password, secret, file or submit control. */
export function isSafeInputField({tag, type, name, id, autocomplete} = {}) {
  const upperTag = String(tag || '').toUpperCase()
  if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(upperTag)) return false
  const lowerType = String(type || '').toLowerCase()
  if (upperTag === 'INPUT' && UNSAFE_INPUT_TYPES.has(lowerType)) return false
  const auto = String(autocomplete || '').toLowerCase()
  if (auto.includes('password') || auto.includes('cc-') || auto === 'one-time-code') return false
  if (UNSAFE_FIELD_NAMES.test(String(name || '')) || UNSAFE_FIELD_NAMES.test(String(id || ''))) return false
  return true
}

/** Whether a Host header refers to this computer's loopback addresses (where localhost vs 127.0.0.1 already isolates cookies). */
export function isLoopbackHost(hostHeader = '') {
  const host = String(hostHeader).trim().toLowerCase().replace(/:\d+$/, '')
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

/** A cookie of the site, made to work on the proxy's own address, with an optional per-site prefix for shared-host devices. */
export function localCookie(cookie, sidePrefix = '') {
  const cleaned = cookie
    .replace(/;\s*domain=[^;]*/i, '')
    .replace(/;\s*secure/i, '')
    .replace(/;\s*samesite=none/i, '; SameSite=Lax')
  if (!sidePrefix) return cleaned
  const eq = cleaned.indexOf('=')
  if (eq <= 0) return cleaned
  const name = cleaned.slice(0, eq).trim()
  if (name.startsWith(sidePrefix)) return cleaned
  return `${sidePrefix}${name}=${cleaned.slice(eq + 1)}`
}

const ALL_COOKIE_PREFIXES = ['__sbs_left_', '__sbs_right_']

/** Filter and unprefix incoming Cookie header for one side's upstream request, keeping the two sites' cookie jars apart. */
export function unprefixCookies(cookieHeader, sidePrefix = '') {
  const raw = String(cookieHeader ?? '').trim()
  if (!raw) return ''
  const parts = raw.split(/;\s*/).filter(Boolean)
  if (!sidePrefix) {
    return parts.filter((pair) => !ALL_COOKIE_PREFIXES.some((p) => pair.startsWith(p))).join('; ')
  }
  const chosen = new Map()
  const fallback = new Map()
  for (const pair of parts) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1)
    if (name.startsWith(sidePrefix)) {
      chosen.set(name.slice(sidePrefix.length), value)
    } else if (!ALL_COOKIE_PREFIXES.some((p) => name.startsWith(p))) {
      fallback.set(name, value)
    }
  }
  for (const [name, value] of chosen) fallback.set(name, value)
  return [...fallback.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}

/** A page of the site with links to the site itself kept inside the proxy, and the viewer's script added. */
export function localPage(page, origin, options = {}) {
  const kept = page.split(`href="${origin}/`).join('href="/').split(`href="${origin}"`).join('href="/"')
  const prefixAttr = options.cookiePrefix ? ` data-sbs-prefix="${options.cookiePrefix}"` : ''
  const bannerLink = options.hideBanners ? '<link rel="stylesheet" href="/__migrate-compare-banners.css" id="__sbs-banners-link">' : ''
  const tag = `<script src="/__migrate-compare.js"${prefixAttr}></script>${bannerLink}`
  return /<head[^>]*>/i.test(kept) ? kept.replace(/<head[^>]*>/i, (head) => head + tag) : tag + kept
}

// The script each proxied page gets. It talks to the viewer's page only.
const INJECTED = `(() => {
  if (window.top === window) return
  const scriptEl = document.currentScript
  const cookiePrefix = (scriptEl && scriptEl.dataset && scriptEl.dataset.sbsPrefix) || ''
  if (cookiePrefix) {
    const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie') || Object.getOwnPropertyDescriptor(HTMLDocument.prototype, 'cookie')
    if (desc && desc.get && desc.set) {
      const otherPrefixes = ['__sbs_left_', '__sbs_right_'].filter((p) => p !== cookiePrefix)
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        get() {
          const raw = desc.get.call(document) || ''
          return raw.split(/;\\s*/).filter(Boolean).flatMap((pair) => {
            if (otherPrefixes.some((p) => pair.startsWith(p))) return []
            return [pair.startsWith(cookiePrefix) ? pair.slice(cookiePrefix.length) : pair]
          }).join('; ')
        },
        set(value) {
          const text = String(value || '').trim()
          const eq = text.indexOf('=')
          const prefixed = (eq > 0 && !text.startsWith(cookiePrefix)) ? cookiePrefix + text : text
          desc.set.call(document, prefixed)
        }
      })
    }
  }

  const say = (message) => window.parent.postMessage({sideBySide: true, ...message}, '*')
  const here = () => location.pathname + location.search + location.hash
  const room = () => Math.max(1, document.documentElement.scrollHeight - innerHeight)
  let quietUntil = 0
  let waiting = false
  let applyingInput = false
  let measuring = false

  addEventListener('scroll', () => {
    if (Date.now() < quietUntil || waiting) return
    waiting = true
    requestAnimationFrame(() => { waiting = false; say({kind: 'scroll', y: scrollY, share: scrollY / room()}) })
  }, {passive: true})

  const labelOf = (element) => (element.innerText || element.getAttribute?.('aria-label') || element.getAttribute?.('placeholder') || element.value || '').trim().replace(/\\s+/g, ' ').slice(0, 80)

  const unsafeTypes = new Set(['password', 'hidden', 'submit', 'reset', 'button', 'image', 'file'])
  const unsafeNames = /pass(word|wd|code)?|pwd|secret|token|api[-_]?key|cvv|cvc|card[-_]?num/i
  const isSafeField = (el) => {
    if (!el || !['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return false
    const t = String(el.type || '').toLowerCase()
    if (el.tagName === 'INPUT' && unsafeTypes.has(t)) return false
    const auto = String(el.getAttribute('autocomplete') || '').toLowerCase()
    if (auto.includes('password') || auto.includes('cc-') || auto === 'one-time-code') return false
    if (unsafeNames.test(el.name || '') || unsafeNames.test(el.id || '')) return false
    return true
  }

  const findMatch = (message) => {
    let found = null
    const distance = (element) => {
      const box = element.getBoundingClientRect()
      return Math.hypot((box.x + box.width / 2) / Math.max(1, innerWidth) - (message.x ?? 0.5), (box.y + box.height / 2) / Math.max(1, innerHeight) - (message.y ?? 0.5))
    }
    if (message.tag && message.fieldId) {
      const byId = document.getElementById(message.fieldId)
      if (byId && byId.tagName === message.tag) return byId
    }
    if (message.tag && message.name) {
      const byName = [...document.querySelectorAll(message.tag)].filter((el) => el.name === message.name && el.getClientRects().length)
      if (byName.length) return byName.sort((a, b) => distance(a) - distance(b))[0]
    }
    if (message.tag && message.label) {
      const same = [...document.querySelectorAll(message.tag)].filter((element) => labelOf(element) === message.label && element.getClientRects().length)
      found = same.sort((a, b) => distance(a) - distance(b))[0] || null
    }
    if (!found && typeof message.x === 'number' && typeof message.y === 'number') {
      found = document.elementFromPoint(message.x * innerWidth, message.y * innerHeight)
    }
    return found
  }

  addEventListener('click', (event) => {
    if (!event.isTrusted) return
    const link = event.target.closest && event.target.closest('a[href]')
    if (link && link.origin === location.origin && !link.hasAttribute('download') && link.target !== '_blank' && (link.pathname !== location.pathname || link.search !== location.search)) {
      say({kind: 'open', path: link.pathname + link.search + link.hash})
      return
    }
    const control = (event.target.closest && event.target.closest('button, [role=button], [role=tab], summary, a, label, input, select')) || event.target
    if (control && control.tagName === 'INPUT' && String(control.type || '').toLowerCase() === 'submit') return
    say({kind: 'click', tag: control.tagName, label: labelOf(control), x: event.clientX / innerWidth, y: event.clientY / innerHeight})
  }, true)

  const onFieldEdit = (event) => {
    if (!event.isTrusted || applyingInput) return
    const el = event.target
    if (!isSafeField(el)) return
    const box = el.getBoundingClientRect()
    const checkable = el.tagName === 'INPUT' && ['checkbox', 'radio'].includes(String(el.type || '').toLowerCase())
    say({
      kind: 'input',
      tag: el.tagName,
      inputType: String(el.type || '').toLowerCase(),
      name: el.name || '',
      fieldId: el.id || '',
      label: labelOf(el),
      value: checkable ? '' : el.value,
      checked: checkable ? Boolean(el.checked) : null,
      x: (box.x + box.width / 2) / Math.max(1, innerWidth),
      y: (box.y + box.height / 2) / Math.max(1, innerHeight),
    })
  }
  addEventListener('input', onFieldEdit, true)
  addEventListener('change', onFieldEdit, true)

  let highlightBox = null
  const showBox = (element, color) => {
    if (!element || !element.getBoundingClientRect) {
      if (highlightBox) highlightBox.style.display = 'none'
      return null
    }
    const rect = element.getBoundingClientRect()
    if (!highlightBox) {
      highlightBox = document.createElement('div')
      highlightBox.id = '__sbs-measure-box'
      highlightBox.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;box-sizing:border-box;border-radius:2px;'
      document.documentElement.appendChild(highlightBox)
    }
    highlightBox.style.display = 'block'
    highlightBox.style.border = '2px solid ' + color
    highlightBox.style.background = color === '#2563eb' ? 'rgba(37,99,235,0.10)' : 'rgba(217,119,6,0.12)'
    highlightBox.style.left = rect.left + 'px'
    highlightBox.style.top = rect.top + 'px'
    highlightBox.style.width = rect.width + 'px'
    highlightBox.style.height = rect.height + 'px'
    return {
      x: Math.round(rect.left + scrollX),
      y: Math.round(rect.top + scrollY),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    }
  }

  let hoverWaiting = false
  addEventListener('mousemove', (event) => {
    if (!measuring || hoverWaiting) return
    hoverWaiting = true
    requestAnimationFrame(() => {
      hoverWaiting = false
      if (!measuring) return
      const el = event.target
      if (!el || el === document.documentElement || el === document.body || el.id === '__sbs-measure-box') return
      const rect = showBox(el, '#2563eb')
      if (!rect) return
      say({
        kind: 'hover',
        tag: el.tagName,
        label: labelOf(el),
        x: event.clientX / Math.max(1, innerWidth),
        y: event.clientY / Math.max(1, innerHeight),
        rect,
      })
    })
  }, {passive: true})

  const setBannerCss = (active, css) => {
    const link = document.getElementById('__sbs-banners-link')
    if (link && !active) link.remove()
    let style = document.getElementById('__sbs-banners-style')
    if (!active) {
      if (style) style.remove()
      return
    }
    if (!style) {
      style = document.createElement('style')
      style.id = '__sbs-banners-style'
      ;(document.head || document.documentElement).appendChild(style)
    }
    style.textContent = css || ''
  }

  addEventListener('message', (event) => {
    const message = event.data
    if (!message || !message.sideBySide) return
    if (message.kind === 'scroll') {
      quietUntil = Date.now() + 250
      scrollTo({top: message.byShare ? message.share * room() : message.y, behavior: 'instant'})
    }
    if (message.kind === 'click') {
      const found = findMatch(message)
      if (found && !(found.tagName === 'INPUT' && String(found.type || '').toLowerCase() === 'submit')) found.click()
    }
    if (message.kind === 'input') {
      const found = findMatch(message)
      if (found && isSafeField(found)) {
        applyingInput = true
        try {
          if (typeof message.checked === 'boolean' && ['checkbox', 'radio'].includes(String(found.type || '').toLowerCase())) {
            found.checked = message.checked
          } else {
            const proto = found.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : found.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
            if (setter) setter.call(found, message.value ?? '')
            else found.value = message.value ?? ''
          }
          found.dispatchEvent(new Event('input', {bubbles: true}))
          found.dispatchEvent(new Event('change', {bubbles: true}))
        } finally {
          applyingInput = false
        }
      }
    }
    if (message.kind === 'measure-mode') {
      measuring = Boolean(message.active)
      if (!measuring && highlightBox) highlightBox.style.display = 'none'
    }
    if (message.kind === 'measure-find') {
      if (!measuring) return
      const found = findMatch(message)
      const rect = showBox(found, '#d97706')
      say({kind: 'measured', tag: found ? found.tagName : '', label: found ? labelOf(found) : '', rect})
    }
    if (message.kind === 'banners') {
      setBannerCss(Boolean(message.active), message.css || '')
    }
    if (message.kind === 'open' && here() !== message.path) location.assign(message.path)
  })

  const told = () => say({kind: 'at', path: here(), title: document.title})
  for (const name of ['pushState', 'replaceState']) {
    const original = history[name]
    history[name] = function (...values) { const result = original.apply(this, values); told(); return result }
  }
  addEventListener('popstate', told)
  told()
})()`

const VIEWER = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Website migrate compare</title>
<style>
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; font: 13px/1.3 system-ui, sans-serif; color: #21212b; background: #e9e9ee; }
  body { display: flex; flex-direction: column; overflow: hidden; }
  form, .subbar { flex: none; display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center; padding: 6px 8px; background: #fff; border-bottom: 1px solid #d0d0d0; }
  .subbar { background: #f6f6fa; font-size: 12px; }
  .subbar[hidden], #overlay-tools[hidden], #drawer[hidden] { display: none !important; }
  #overlay-tools { display: inline-flex; gap: 6px; align-items: center; padding: 2px 6px; background: #f1f1f7; border-radius: 4px; }
  input[type=text] { flex: 1; min-width: 120px; padding: 5px 8px; border: 1px solid #b9b9c4; border-radius: 4px; font: inherit; }
  #right-path { flex: 0.8; min-width: 110px; color: #464655; }
  select, button { padding: 5px 8px; border: 1px solid #b9b9c4; border-radius: 4px; background: #fff; font: inherit; cursor: pointer; }
  button:hover { background: #f3f3f8; }
  button.active-verdict { background: #21212b; color: #fff; border-color: #21212b; }
  label { display: inline-flex; gap: 4px; align-items: center; white-space: nowrap; }
  #devices-count, #toast { color: #5b5b6b; }
  #toast { font-size: 12px; }
  main { flex: 1; position: relative; display: grid; grid-template-columns: 1fr 1fr; gap: 2px; min-height: 0; }
  main[data-view=left], main[data-view=right] { grid-template-columns: 1fr; }
  main[data-view=left] #right-half, main[data-view=right] #left-half { display: none; }
  main[data-view=overlay] { grid-template-columns: 1fr; isolation: isolate; background: #000; }
  main[data-view=overlay] #left-half, main[data-view=overlay] #right-half { grid-area: 1 / 1; background: transparent; pointer-events: none; }
  main[data-view=overlay] #left-half h2 { width: 50%; pointer-events: auto; border-right: 1px solid #3a3a4a; }
  main[data-view=overlay] #right-half h2 { width: 50%; margin-left: 50%; pointer-events: auto; }
  main[data-view=overlay] #left-half .pane { pointer-events: auto; }
  main[data-view=overlay] #right-half .pane { background: transparent; pointer-events: auto; }
  main[data-view=overlay][data-diff="1"] #right-half .pane { mix-blend-mode: difference; }
  section { display: grid; grid-template-rows: 24px 1fr; min-width: 0; min-height: 0; background: #fff; }
  h2 { margin: 0; padding: 0 8px; height: 24px; font-size: 12px; font-weight: 600; background: #21212b; color: #fff; display: flex; align-items: center; justify-content: space-between; gap: 8px; overflow: hidden; white-space: nowrap; }
  .side-title { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
  .status-badge { font-weight: 600; font-size: 11px; padding: 1px 5px; border-radius: 3px; background: #3a3a4a; color: #e9e9ee; }
  .status-badge[data-tone=ok] { background: #166534; color: #dcfce7; }
  .status-badge[data-tone=redirect] { background: #92400e; color: #fef3c7; }
  .status-badge[data-tone=bad] { background: #991b1b; color: #fee2e2; }
  .status-badge:empty { display: none; }
  h2 .at-path { font-weight: 400; opacity: .75; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pane { position: relative; overflow: hidden; min-height: 0; background: #fff; }
  iframe { position: absolute; top: 0; left: 0; border: 0; transform-origin: 0 0; background: #fff; }
  #drawer { flex: none; max-height: 180px; overflow: auto; background: #fff; border-bottom: 1px solid #d0d0d0; padding: 6px 8px; }
  #drawer table { width: 100%; border-collapse: collapse; font-size: 12px; }
  #drawer th, #drawer td { text-align: left; padding: 4px 6px; border-bottom: 1px solid #ececf2; }
  #drawer tr.current-row { background: #eef2ff; font-weight: 600; }
  #drawer tr:hover { background: #f5f5fa; cursor: pointer; }
  dialog { border: 1px solid #b9b9c4; border-radius: 6px; padding: 12px; width: min(560px, 92vw); font: inherit; }
  dialog textarea { width: 100%; height: 150px; margin: 8px 0; font: 12px/1.4 ui-monospace, monospace; padding: 6px; }
  .diff-hot { color: #b91c1c; font-weight: 600; }
</style>
</head>
<body>
<form id="bar">
  <input type="text" id="path" value="/" aria-label="Left page address" title="Left page address" spellcheck="false">
  <input type="text" id="right-path" value="/" aria-label="Right page address" title="Right page address (follows mapping unless edited)" spellcheck="false">
  <button type="submit">Open</button>
  <label>Show <select id="view">
    <option value="both">both sites</option>
    <option value="overlay">overlay</option>
    <option value="left">LEFT_NAME only</option>
    <option value="right">RIGHT_NAME only</option>
  </select></label>
  <span id="overlay-tools" hidden>
    <label>Opacity <input type="range" id="opacity" min="0" max="100" value="50" style="width:72px"> <span id="opacity-val">50%</span></label>
    <button type="button" id="blink" title="Switch between left and right (shortcut: x)">Blink</button>
    <label><input type="checkbox" id="diff-blend"> Difference</label>
  </span>
  <label>Width <select id="width">
    <option value="1920">1920 px</option>
    <option value="0">as wide as it fits</option>
    <option value="1440">1440 px</option>
    <option value="390">390 px (phone)</option>
    <option value="1440/390">1440 / 390 px</option>
    <option value="1920/390">1920 / 390 px</option>
  </select></label>
  <label>Scroll <select id="scroll">
    <option value="pixels">same distance</option>
    <option value="share">same share of the page</option>
  </select></label>
  <label><input type="checkbox" id="together" checked> Move together</label>
  <label><input type="checkbox" id="devices" checked> Follow other devices <span id="devices-count"></span></label>
  <label><input type="checkbox" id="hide-banners"> Hide banners</label>
  <button type="button" id="edit-selectors" title="Add custom CSS selectors to hide">+</button>
  <label><input type="checkbox" id="measure"> Measure</label>
  <button type="button" id="pages-toggle">Pages</button>
  <button type="button" id="screenshot-btn" title="Save picture of what is on screen">Screenshot</button>
  <span id="toast" aria-live="polite"></span>
</form>

<div id="review-bar" class="subbar" hidden>
  <button type="button" id="prev-page" title="Previous page (k or Left arrow)">← Prev</button>
  <button type="button" id="list-drawer-btn" title="Show or hide all pages">0 of 0</button>
  <button type="button" id="next-page" title="Next page (j or Right arrow)">Next →</button>
  <button type="button" data-verdict="same" title="Shortcut: 1">Same</button>
  <button type="button" data-verdict="differs" title="Shortcut: 2">Differs</button>
  <button type="button" data-verdict="broken" title="Shortcut: 3">Broken</button>
  <input type="text" id="review-note" placeholder="Note (Enter to focus, Esc when done)" aria-label="Review note">
  <button type="button" id="load-pages-btn">Load list…</button>
  <button type="button" id="check-status-btn">Check statuses</button>
  <button type="button" id="export-csv-btn">CSV</button>
  <button type="button" id="export-md-btn">Markdown</button>
</div>

<div id="drawer" hidden>
  <table>
    <thead><tr><th>#</th><th>Left</th><th>Left status</th><th>Right</th><th>Right status</th><th>Verdict</th><th>Note</th></tr></thead>
    <tbody id="drawer-rows"></tbody>
  </table>
</div>

<div id="measure-bar" class="subbar" hidden>
  <span id="measure-readout">Point at any element on either side to compare position and size.</span>
</div>

<main id="halves" data-view="both">
  <section id="left-half">
    <h2><span class="side-title">LEFT_NAME <span id="left-status" class="status-badge"></span></span><span id="left-at" class="at-path"></span></h2>
    <div class="pane"><iframe id="left" title="LEFT_NAME"></iframe></div>
  </section>
  <section id="right-half">
    <h2><span class="side-title">RIGHT_NAME <span id="right-status" class="status-badge"></span></span><span id="right-at" class="at-path"></span></h2>
    <div class="pane"><iframe id="right" title="RIGHT_NAME"></iframe></div>
  </section>
</main>

<dialog id="pages-dialog">
  <form method="dialog" id="pages-form">
    <strong>Load pages to review</strong>
    <p style="margin:4px 0;font-size:12px;color:#555">Paste one path or URL per line (or <code>left, right</code> pairs), or read a sitemap from the left site.</p>
    <div style="display:flex;gap:6px;margin-top:6px">
      <input type="text" id="sitemap-url" value="/sitemap.xml" placeholder="/sitemap.xml">
      <button type="button" id="fetch-sitemap-btn">Read sitemap</button>
    </div>
    <textarea id="pages-textarea" placeholder="/&#10;/about&#10;/pricing, /plans"></textarea>
    <div style="display:flex;justify-content:flex-end;gap:6px">
      <button type="button" id="cancel-pages-btn">Cancel</button>
      <button type="submit" id="apply-pages-btn">Use this list</button>
    </div>
  </form>
</dialog>

<script>
  const BOOT = __BOOT_JSON__
  const own = ['localhost', '127.0.0.1'].includes(location.hostname)
  const bases = {
    left: 'http://' + (own ? 'localhost' : location.hostname) + ':LEFT_PORT',
    right: 'http://' + (own ? '127.0.0.1' : location.hostname) + ':RIGHT_PORT',
  }
  const frames = {left: document.getElementById('left'), right: document.getElementById('right')}
  const halves = document.getElementById('halves')
  const control = (id) => document.getElementById(id)
  const [together, devices, scrollMode, width, view, pathBox, rightPathBox] =
    ['together', 'devices', 'scroll', 'width', 'view', 'path', 'right-path'].map(control)

  let mapPairs = BOOT.map || []
  let review = BOOT.review || {currentIndex: 0, items: []}
  let extraSelectors = [...(BOOT.bannerSelectors || [])]
  try {
    const savedSel = localStorage.getItem('sbs_extra_selectors')
    if (savedSel) extraSelectors = [...new Set([...extraSelectors, ...JSON.parse(savedSel)])]
  } catch {}

  control('hide-banners').checked = Boolean(BOOT.hideBanners)
  if (BOOT.singleSite) width.value = '1440/390'

  const narrow = innerWidth < 900
  if (narrow) { view.value = 'left'; width.value = '0'; scrollMode.value = 'share' }

  const shown = () => (view.value === 'both' || view.value === 'overlay' ? ['left', 'right'] : [view.value])
  const other = (side) => (side === 'left' ? 'right' : 'left')
  const sideOf = (source) => Object.keys(frames).find((side) => frames[side].contentWindow === source)
  const tell = (side, message) => frames[side].contentWindow?.postMessage({sideBySide: true, ...message, byShare: scrollMode.value === 'share'}, bases[side])
  const me = Math.random().toString(36).slice(2)
  const post = (message) => { if (devices.checked) fetch('/__say', {method: 'POST', body: JSON.stringify({...message, from: me})}).catch(() => {}) }

  let currentLeft = '/'
  let currentRight = '/'
  let rightEditedManually = false
  let blinkState = null
  let lastHover = null

  function toast(text) {
    control('toast').textContent = text
    clearTimeout(toast.timer)
    if (text) toast.timer = setTimeout(() => { control('toast').textContent = '' }, 4000)
  }

  function normPath(p) {
    const t = String(p || '').trim()
    if (!t) return '/'
    return t.startsWith('/') ? t : '/' + t
  }

  function lookupMapped(fromSide, rawPath) {
    const norm = normPath(rawPath)
    if (!mapPairs.length) return norm
    const from = fromSide === 'right' ? 'right' : 'left'
    const to = from === 'left' ? 'right' : 'left'
    const hashAt = norm.indexOf('#')
    const noHash = hashAt > -1 ? norm.slice(0, hashAt) : norm
    const hash = hashAt > -1 ? norm.slice(hashAt) : ''
    const qAt = noHash.indexOf('?')
    const pathname = qAt > -1 ? noHash.slice(0, qAt) : noHash
    const search = qAt > -1 ? noHash.slice(qAt) : ''
    const exact = mapPairs.find((p) => p[from] === norm)
    if (exact) return exact[to]
    const wq = search ? mapPairs.find((p) => p[from] === pathname + search) : null
    if (wq) return wq[to] + hash
    const bp = mapPairs.find((p) => p[from] === pathname)
    if (bp) {
      const target = bp[to]
      if (target.includes('#')) return target
      if (target.includes('?')) return target + hash
      return target + search + hash
    }
    return norm
  }

  pathBox.addEventListener('input', () => {
    if (!rightEditedManually) rightPathBox.value = lookupMapped('left', pathBox.value)
  })
  rightPathBox.addEventListener('input', () => {
    rightEditedManually = rightPathBox.value.trim() !== lookupMapped('left', pathBox.value)
  })

  function openPair(leftPath, rightPath) {
    currentLeft = normPath(leftPath)
    currentRight = rightPath ? normPath(rightPath) : lookupMapped('left', currentLeft)
    const active = shown()
    if (active.includes('left')) frames.left.src = bases.left + currentLeft
    if (active.includes('right')) frames.right.src = bases.right + currentRight
    pathBox.value = currentLeft
    rightPathBox.value = currentRight
    rightEditedManually = currentRight !== lookupMapped('left', currentLeft)
    history.replaceState(null, '', '#' + currentLeft)
    syncReviewSelectionToPath()
  }

  function widthForSide(side, paneWidth) {
    const raw = width.value
    if (raw.includes('/')) {
      const [lw, rw] = raw.split('/').map(Number)
      return side === 'left' ? lw : rw
    }
    return Number(raw) || paneWidth
  }

  function applyOverlay() {
    const isOverlay = view.value === 'overlay'
    control('overlay-tools').hidden = !isOverlay
    halves.dataset.diff = (isOverlay && control('diff-blend').checked) ? '1' : '0'
    const rightPane = control('right-half').querySelector('.pane')
    if (!isOverlay) {
      rightPane.style.opacity = ''
      rightPane.style.pointerEvents = ''
      return
    }
    const pct = blinkState !== null ? blinkState : Number(control('opacity').value)
    const effective = control('diff-blend').checked && blinkState === null ? 100 : pct
    control('opacity-val').textContent = pct + '%'
    rightPane.style.opacity = String(effective / 100)
    rightPane.style.pointerEvents = effective < 50 ? 'none' : 'auto'
  }

  function size() {
    halves.dataset.view = view.value
    applyOverlay()
    for (const side of shown()) {
      const frame = frames[side]
      const pane = frame.parentElement
      const wanted = widthForSide(side, pane.clientWidth) || pane.clientWidth
      const scale = Math.min(1, pane.clientWidth / wanted)
      frame.style.width = wanted + 'px'
      frame.style.height = pane.clientHeight / scale + 'px'
      frame.style.transform = 'scale(' + scale + ')'
      frame.style.left = (pane.clientWidth - wanted * scale) / 2 + 'px'
    }
  }

  addEventListener('resize', size)
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(size).observe(halves)
  addEventListener('hashchange', () => openPair(decodeURIComponent(location.hash.slice(1)) || '/'))
  width.addEventListener('change', size)
  view.addEventListener('change', () => { blinkState = null; size(); openPair(currentLeft, currentRight) })
  control('opacity').addEventListener('input', () => { blinkState = null; applyOverlay() })
  control('diff-blend').addEventListener('change', applyOverlay)
  control('blink').addEventListener('click', () => {
    if (view.value !== 'overlay') { view.value = 'overlay'; size() }
    blinkState = blinkState === 0 ? 100 : 0
    applyOverlay()
  })

  control('bar').addEventListener('submit', (event) => {
    event.preventDefault()
    const l = normPath(pathBox.value.trim() || '/')
    const r = rightEditedManually ? normPath(rightPathBox.value.trim() || l) : lookupMapped('left', l)
    openPair(l, r)
    post({kind: 'goto', path: currentLeft, rightPath: currentRight})
  })

  async function broadcastBannerSettings() {
    const active = control('hide-banners').checked
    const res = await fetch('/__banners-css', {
      method: 'POST',
      body: JSON.stringify({active, selectors: extraSelectors}),
    }).then((r) => r.json()).catch(() => ({css: ''}))
    for (const side of ['left', 'right']) tell(side, {kind: 'banners', active, css: res.css})
  }
  control('hide-banners').addEventListener('change', broadcastBannerSettings)
  control('edit-selectors').addEventListener('click', () => {
    const next = prompt('Extra CSS selectors to hide (comma-separated):', extraSelectors.join(', '))
    if (next === null) return
    extraSelectors = next.split(',').map((s) => s.trim()).filter(Boolean)
    try { localStorage.setItem('sbs_extra_selectors', JSON.stringify(extraSelectors)) } catch {}
    if (!control('hide-banners').checked && extraSelectors.length) control('hide-banners').checked = true
    broadcastBannerSettings()
  })

  control('measure').addEventListener('change', () => {
    const active = control('measure').checked
    control('measure-bar').hidden = !active
    lastHover = null
    if (!active) control('measure-readout').textContent = 'Point at any element on either side to compare position and size.'
    for (const side of ['left', 'right']) tell(side, {kind: 'measure-mode', active})
  })

  function setStatusBadge(side, label, status) {
    const el = control(side + '-status')
    el.textContent = label || ''
    const code = Number(status) || 0
    el.dataset.tone = !code ? '' : (label && label.includes('→') && code < 400) ? 'redirect' : code >= 400 ? 'bad' : code >= 300 ? 'redirect' : 'ok'
    if (review.items.length) {
      const item = review.items[review.currentIndex]
      if (item && ((side === 'left' && item.left === currentLeft) || (side === 'right' && item.right === currentRight))) {
        const key = side === 'left' ? 'leftStatus' : 'rightStatus'
        if (item[key] !== label) {
          item[key] = label
          renderReview()
        }
      }
    }
  }

  function fmtDelta(n) {
    const v = Math.round(n)
    return (v > 0 ? '+' + v : String(v)) + ' px'
  }

  // Messages reported by the two frames.
  addEventListener('message', (event) => {
    const message = event.data
    const side = sideOf(event.source)
    if (!side || !message || !message.sideBySide) return

    if (message.kind === 'at') {
      control(side + '-at').textContent = message.path
      if (side === 'left') { currentLeft = message.path; pathBox.value = message.path; history.replaceState(null, '', '#' + currentLeft) }
      if (side === 'right') { currentRight = message.path; rightPathBox.value = message.path }
      if (side === shown()[0]) post({kind: 'path', path: currentLeft, rightPath: currentRight})
      // Ensure active frame modes (banners, measure) stay applied after page navigation.
      if (control('hide-banners').checked) broadcastBannerSettings()
      if (control('measure').checked) tell(side, {kind: 'measure-mode', active: true})
      return
    }

    if (message.kind === 'hover') {
      lastHover = {side, tag: message.tag, rect: message.rect}
      if (shown().includes(other(side))) {
        tell(other(side), {kind: 'measure-find', tag: message.tag, label: message.label, x: message.x, y: message.y})
      } else {
        const r = message.rect
        control('measure-readout').textContent = side + ' <' + message.tag.toLowerCase() + '>: ' + r.x + ', ' + r.y + ' · ' + r.width + ' × ' + r.height + ' px'
      }
      return
    }

    if (message.kind === 'measured' && lastHover && lastHover.side !== side) {
      const leftRect = side === 'right' ? lastHover.rect : message.rect
      const rightRect = side === 'right' ? message.rect : lastHover.rect
      const leftTag = (side === 'right' ? lastHover.tag : message.tag || '?').toLowerCase()
      const rightTag = (side === 'right' ? message.tag || '?' : lastHover.tag).toLowerCase()
      if (!leftRect || !rightRect) {
        control('measure-readout').textContent = 'No matching element found on the other side.'
        return
      }
      const dx = rightRect.x - leftRect.x, dy = rightRect.y - leftRect.y
      const dw = rightRect.width - leftRect.width, dh = rightRect.height - leftRect.height
      const hot = (v) => v !== 0 ? '<span class="diff-hot">' + fmtDelta(v) + '</span>' : fmtDelta(0)
      control('measure-readout').innerHTML =
        'Left &lt;' + leftTag + '&gt;: ' + leftRect.x + ', ' + leftRect.y + ' · ' + leftRect.width + ' × ' + leftRect.height + ' px &nbsp;|&nbsp; ' +
        'Right &lt;' + rightTag + '&gt;: ' + rightRect.x + ', ' + rightRect.y + ' · ' + rightRect.width + ' × ' + rightRect.height + ' px &nbsp;|&nbsp; ' +
        'Δx ' + hot(dx) + ', Δy ' + hot(dy) + ', Δw ' + hot(dw) + ', Δh ' + hot(dh)
      return
    }

    if (!together.checked) return

    if (message.kind === 'open') {
      const counterpart = lookupMapped(side, message.path)
      const nextLeft = side === 'left' ? message.path : counterpart
      const nextRight = side === 'right' ? message.path : counterpart
      currentLeft = nextLeft
      currentRight = nextRight
      pathBox.value = currentLeft
      rightPathBox.value = currentRight
      if (shown().includes(other(side))) tell(other(side), {kind: 'open', path: counterpart})
      post({kind: 'goto', path: currentLeft, rightPath: currentRight})
      return
    }

    if (shown().includes(other(side))) tell(other(side), message)
    post(message)
  })

  // Review list management & persistence.
  function saveReview() {
    if (!review.items.length) return
    fetch('/__review', {method: 'POST', body: JSON.stringify(review)}).catch(() => {})
  }

  function syncReviewSelectionToPath() {
    if (!review.items.length) return
    const idx = review.items.findIndex((it) => it.left === currentLeft && (it.right || lookupMapped('left', it.left)) === currentRight)
    if (idx > -1 && idx !== review.currentIndex) {
      review.currentIndex = idx
      saveReview()
    }
    renderReview()
  }

  function renderReview() {
    const count = review.items.length
    control('pages-toggle').textContent = count ? 'Pages (' + (review.currentIndex + 1) + '/' + count + ')' : 'Pages'
    if (!count) {
      control('list-drawer-btn').textContent = '0 of 0'
      control('review-note').value = ''
      for (const btn of document.querySelectorAll('[data-verdict]')) btn.classList.remove('active-verdict')
      control('drawer-rows').innerHTML = ''
      return
    }
    if (review.currentIndex >= count) review.currentIndex = count - 1
    if (review.currentIndex < 0) review.currentIndex = 0
    const cur = review.items[review.currentIndex]
    control('list-drawer-btn').textContent = (review.currentIndex + 1) + ' of ' + count
    control('review-note').value = cur.note || ''
    for (const btn of document.querySelectorAll('[data-verdict]')) {
      btn.classList.toggle('active-verdict', btn.dataset.verdict === cur.verdict)
    }
    const tbody = control('drawer-rows')
    tbody.innerHTML = ''
    review.items.forEach((it, idx) => {
      const tr = document.createElement('tr')
      if (idx === review.currentIndex) tr.className = 'current-row'
      const cells = [idx + 1, it.left, it.leftStatus || '', it.right || lookupMapped('left', it.left), it.rightStatus || '', it.verdict || '', it.note || '']
      for (const val of cells) {
        const td = document.createElement('td')
        td.textContent = String(val)
        tr.appendChild(td)
      }
      tr.addEventListener('click', () => jumpToReviewIndex(idx))
      tbody.appendChild(tr)
    })
  }

  function jumpToReviewIndex(index) {
    if (!review.items.length) return
    review.currentIndex = (index + review.items.length) % review.items.length
    const item = review.items[review.currentIndex]
    const r = item.right || lookupMapped('left', item.left)
    openPair(item.left, r)
    post({kind: 'goto', path: currentLeft, rightPath: currentRight})
    renderReview()
    saveReview()
  }

  function setVerdict(verdict) {
    if (!review.items.length) return
    const item = review.items[review.currentIndex]
    item.verdict = item.verdict === verdict ? '' : verdict
    renderReview()
    saveReview()
  }

  control('pages-toggle').addEventListener('click', () => {
    const bar = control('review-bar')
    bar.hidden = !bar.hidden
    if (bar.hidden) control('drawer').hidden = true
  })
  control('list-drawer-btn').addEventListener('click', () => {
    control('drawer').hidden = !control('drawer').hidden
  })
  control('prev-page').addEventListener('click', () => jumpToReviewIndex(review.currentIndex - 1))
  control('next-page').addEventListener('click', () => jumpToReviewIndex(review.currentIndex + 1))
  for (const btn of document.querySelectorAll('[data-verdict]')) {
    btn.addEventListener('click', () => setVerdict(btn.dataset.verdict))
  }
  control('review-note').addEventListener('input', () => {
    if (!review.items.length) return
    review.items[review.currentIndex].note = control('review-note').value
    renderReview()
    saveReview()
  })
  control('review-note').addEventListener('keydown', (event) => {
    if (event.key === 'Escape' || event.key === 'Enter') {
      event.preventDefault()
      control('review-note').blur()
    }
  })

  control('load-pages-btn').addEventListener('click', () => {
    control('pages-textarea').value = review.items.map((it) => it.right && it.right !== lookupMapped('left', it.left) ? it.left + ', ' + it.right : it.left).join('\\n')
    control('pages-dialog').showModal()
  })
  control('cancel-pages-btn').addEventListener('click', () => control('pages-dialog').close())
  control('fetch-sitemap-btn').addEventListener('click', async () => {
    const url = control('sitemap-url').value.trim() || '/sitemap.xml'
    toast('Reading sitemap…')
    const res = await fetch('/__sitemap?url=' + encodeURIComponent(url)).then((r) => r.json()).catch(() => ({error: 'Failed to read sitemap'}))
    if (res.error) { toast(res.error); return }
    control('pages-textarea').value = (res.items || []).map((it) => it.left).join('\\n')
    toast('Found ' + (res.items || []).length + ' pages')
  })
  control('pages-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    const text = control('pages-textarea').value
    const res = await fetch('/__parse-pages', {method: 'POST', body: JSON.stringify({text})}).then((r) => r.json())
    const existing = new Map(review.items.map((it) => [it.left + '\\0' + it.right, it]))
    review = {
      currentIndex: 0,
      items: (res.items || []).map((it) => existing.get(it.left + '\\0' + it.right) || {...it, verdict: '', note: '', leftStatus: '', rightStatus: '', screenshots: []}),
    }
    control('pages-dialog').close()
    control('review-bar').hidden = false
    renderReview()
    saveReview()
    if (review.items.length) jumpToReviewIndex(0)
  })

  control('check-status-btn').addEventListener('click', async () => {
    if (!review.items.length) { toast('Load a page list first'); return }
    toast('Checking HTTP statuses…')
    const res = await fetch('/__check-status', {method: 'POST', body: JSON.stringify({items: review.items})}).then((r) => r.json()).catch(() => null)
    if (!res || !res.results) { toast('Status check failed'); return }
    res.results.forEach((st, idx) => {
      if (review.items[idx]) {
        review.items[idx].leftStatus = st.leftStatus
        review.items[idx].rightStatus = st.rightStatus
      }
    })
    control('drawer').hidden = false
    renderReview()
    saveReview()
    toast('Statuses updated')
  })

  control('export-csv-btn').addEventListener('click', () => { location.href = '/__review.csv' })
  control('export-md-btn').addEventListener('click', () => { location.href = '/__review.md' })

  // Screen capture of the viewer window (asks permission once per session).
  let captureStream = null
  control('screenshot-btn').addEventListener('click', async () => {
    try {
      if (!captureStream || captureStream.getVideoTracks()[0]?.readyState !== 'live') {
        captureStream = await navigator.mediaDevices.getDisplayMedia({
          video: {displaySurface: 'browser'},
          audio: false,
          preferCurrentTab: true,
        })
      }
      const video = document.createElement('video')
      video.srcObject = captureStream
      video.muted = true
      await video.play()
      await new Promise((r) => requestAnimationFrame(r))
      const box = halves.getBoundingClientRect()
      const scaleX = video.videoWidth / Math.max(1, innerWidth)
      const scaleY = video.videoHeight / Math.max(1, innerHeight)
      const sameTab = Math.abs(video.videoWidth / Math.max(1, video.videoHeight) - innerWidth / Math.max(1, innerHeight)) < 0.08
      const sx = sameTab ? Math.round(box.left * scaleX) : 0
      const sy = sameTab ? Math.round(box.top * scaleY) : 0
      const sw = sameTab ? Math.round(box.width * scaleX) : video.videoWidth
      const sh = sameTab ? Math.round(box.height * scaleY) : video.videoHeight
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, sw)
      canvas.height = Math.max(1, sh)
      canvas.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height)
      video.pause()
      const widthLabel = width.value === '0' ? Math.round(box.width) + 'px' : width.value.replace('/', '-') + 'px'
      const res = await fetch('/__screenshot', {
        method: 'POST',
        body: JSON.stringify({path: currentLeft, width: widthLabel, dataUrl: canvas.toDataURL('image/png')}),
      }).then((r) => r.json())
      if (res.file) {
        if (review.items.length) {
          const cur = review.items[review.currentIndex]
          cur.screenshots = [...new Set([...(cur.screenshots || []), res.file])]
          saveReview()
        }
        toast('Saved ' + res.file)
      } else {
        toast(res.error || 'Could not save screenshot')
      }
    } catch (err) {
      toast('Screenshot cancelled')
    }
  })

  // Keyboard shortcuts for hands-free review and overlay blink.
  addEventListener('keydown', (event) => {
    const tag = document.activeElement?.tagName
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === 'x' || event.key === '\`') {
      event.preventDefault()
      control('blink').click()
      return
    }
    if (event.key === 'o') {
      event.preventDefault()
      view.value = view.value === 'overlay' ? 'both' : 'overlay'
      blinkState = null
      size()
      openPair(currentLeft, currentRight)
      return
    }
    if (!review.items.length) return
    if (event.key === 'j' || event.key === 'ArrowRight') { event.preventDefault(); jumpToReviewIndex(review.currentIndex + 1) }
    else if (event.key === 'k' || event.key === 'ArrowLeft') { event.preventDefault(); jumpToReviewIndex(review.currentIndex - 1) }
    else if (event.key === '1') { event.preventDefault(); setVerdict('same') }
    else if (event.key === '2') { event.preventDefault(); setVerdict('differs') }
    else if (event.key === '3') { event.preventDefault(); setVerdict('broken') }
    else if (event.key === 'Enter' || event.key === 'n') {
      event.preventDefault()
      control('review-bar').hidden = false
      control('review-note').focus()
    }
  })

  // What another device or the proxy server reports.
  const stream = new EventSource('/__events?id=' + me)
  stream.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    if (message.kind === 'hello') {
      control('devices-count').textContent = message.devices > 1 ? '(' + (message.devices - 1) + ' more)' : '(none yet)'
      if (message.path && !started) { started = true; openPair(message.path, message.rightPath) }
      return
    }
    if (message.kind === 'status') {
      setStatusBadge(message.side, message.label, message.status)
      return
    }
    if (!devices.checked || !together.checked) return
    if (message.kind === 'goto') return openPair(message.path, message.rightPath)
    for (const side of shown()) tell(side, message)
  })

  size()
  if (review.items.length) {
    control('review-bar').hidden = false
    renderReview()
  }
  let started = Boolean(location.hash.slice(1))
  if (started) {
    openPair(decodeURIComponent(location.hash.slice(1)))
  } else if (review.items.length) {
    started = true
    const cur = review.items[review.currentIndex] || review.items[0]
    openPair(cur.left, cur.right || lookupMapped('left', cur.left))
  } else if (BOOT.initialPair) {
    started = true
    openPair(BOOT.initialPair.left, BOOT.initialPair.right)
  }
  // Without an address of its own a device opens the page the others are on; alone, the front page.
  setTimeout(() => { if (!started) { started = true; openPair('/') } }, 1500)
</script>
</body>
</html>`

function isDocumentRequest(request, contentType = '') {
  const dest = request.headers['sec-fetch-dest']
  if (dest) return dest === 'document' || dest === 'iframe'
  if (request.method !== 'GET') return false
  const accept = request.headers.accept || ''
  if (accept.includes('text/html') || /text\/html/i.test(contentType)) return true
  if (/image\/|text\/css|application\/javascript/i.test(accept)) return false
  return !/\.(js|mjs|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|map)(\?|$)/i.test(request.url || '')
}

function proxy(target, port, host, {side, getBannerState, onStatus} = {}) {
  const send = target.protocol === 'https:' ? https : http
  let pendingRedirect = null

  return http.createServer((request, response) => {
    if (request.url === '/__migrate-compare.js') {
      response.writeHead(200, {'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store'})
      return response.end(INJECTED)
    }
    if (request.url === '/__migrate-compare-banners.css') {
      const state = getBannerState ? getBannerState() : {active: false, css: ''}
      response.writeHead(200, {'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store'})
      return response.end(state.active ? state.css : '')
    }

    const isolateCookies = !isLoopbackHost(request.headers.host || '')
    const cookiePrefix = isolateCookies && side ? `__sbs_${side}_` : ''

    const headers = {...request.headers, host: target.host, 'accept-encoding': 'identity'}
    if (headers.cookie) {
      const rewrittenCookie = unprefixCookies(headers.cookie, cookiePrefix)
      if (rewrittenCookie) headers.cookie = rewrittenCookie
      else delete headers.cookie
    }
    for (const name of ['origin', 'referer']) {
      if (headers[name]) headers[name] = headers[name].replace(/^https?:\/\/[^/]+/, target.origin)
    }

    const outgoing = send.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      method: request.method,
      path: request.url,
      headers,
    }, (incoming) => {
      const answer = {...incoming.headers}
      for (const name of ['content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'strict-transport-security']) {
        delete answer[name]
      }
      if (answer.location) answer.location = answer.location.replace(target.origin, '')
      if (answer['set-cookie']) answer['set-cookie'] = answer['set-cookie'].map((c) => localCookie(c, cookiePrefix))

      const code = incoming.statusCode || 0
      const isHtml = /text\/html/i.test(answer['content-type'] || '')
      if (onStatus && isDocumentRequest(request, answer['content-type'] || '')) {
        if (code >= 300 && code < 400 && answer.location) {
          const toPath = normalizePath(new URL(answer.location, target.origin).pathname + new URL(answer.location, target.origin).search)
          pendingRedirect = {from: request.url, redirectStatus: code, redirectedTo: toPath, at: Date.now()}
          onStatus({side, path: request.url, status: code, redirectStatus: code, redirectedTo: toPath, label: formatStatus({redirectStatus: code, redirectedTo: toPath})})
        } else if (isHtml || code >= 400) {
          const matchedRedirect = pendingRedirect && (Date.now() - pendingRedirect.at < 4000) && pendingRedirect.redirectedTo === request.url
            ? pendingRedirect
            : null
          if (matchedRedirect) pendingRedirect = null
          const info = {
            side,
            path: request.url,
            status: code,
            redirectStatus: matchedRedirect?.redirectStatus,
            redirectedTo: matchedRedirect?.redirectedTo,
          }
          onStatus({...info, label: formatStatus(info)})
        }
      }

      if (!isHtml) {
        response.writeHead(code, answer)
        return incoming.pipe(response)
      }
      const parts = []
      incoming.on('data', (part) => parts.push(part))
      incoming.on('end', () => {
        delete answer['content-length']
        delete answer['content-encoding']
        const bannerState = getBannerState ? getBannerState() : {active: false}
        response.writeHead(code, answer)
        response.end(localPage(Buffer.concat(parts).toString('utf8'), target.origin, {
          cookiePrefix,
          hideBanners: bannerState.active,
        }))
      })
    })
    outgoing.on('error', (error) => {
      if (onStatus) onStatus({side, path: request.url, status: 502, label: '502'})
      response.writeHead(502, {'content-type': 'text/plain; charset=utf-8'})
      response.end(`${target.origin} did not answer: ${error.message}`)
    })
    request.pipe(outgoing)
  }).listen(port, host)
}

function fetchUrlText(targetUrl, redirectDepth = 0) {
  return new Promise((resolve, reject) => {
    if (redirectDepth > 5) return reject(new Error('Too many redirects'))
    const parsed = new URL(targetUrl)
    const client = parsed.protocol === 'https:' ? https : http
    const req = client.request(parsed, {method: 'GET', timeout: 10000, headers: {'accept-encoding': 'identity'}}, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        return resolve(fetchUrlText(new URL(res.headers.location, parsed).href, redirectDepth + 1))
      }
      if (res.statusCode >= 400) {
        res.resume()
        return reject(new Error(`HTTP ${res.statusCode}`))
      }
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })
    req.on('timeout', () => req.destroy(new Error('Timed out')))
    req.on('error', reject)
    req.end()
  })
}

/** Probe a single URL's HTTP status, recording the first redirect if any and the final status code. */
export function probeUrlStatus(originUrl, pagePath, method = 'HEAD', depth = 0, firstRedirect = null) {
  return new Promise((resolve) => {
    if (depth > 5) {
      return resolve(formatStatus({status: firstRedirect?.code || 310, redirectStatus: firstRedirect?.code, redirectedTo: firstRedirect?.to}))
    }
    let target
    try { target = new URL(normalizePath(pagePath), originUrl) } catch { return resolve('ERR') }
    const client = target.protocol === 'https:' ? https : http
    const req = client.request(target, {method, timeout: 8000}, (res) => {
      const code = res.statusCode || 0
      res.resume()
      if (code === 405 && method === 'HEAD') {
        return resolve(probeUrlStatus(originUrl, pagePath, 'GET', depth, firstRedirect))
      }
      if (code >= 300 && code < 400 && res.headers.location) {
        const nextUrl = new URL(res.headers.location, target)
        const nextPath = nextUrl.origin === new URL(originUrl).origin ? (nextUrl.pathname + nextUrl.search) : nextUrl.href
        const redirectInfo = firstRedirect || {code, to: nextPath}
        if (nextUrl.protocol === 'http:' || nextUrl.protocol === 'https:') {
          return resolve(probeUrlStatus(nextUrl.origin, nextUrl.pathname + nextUrl.search, 'HEAD', depth + 1, redirectInfo))
        }
        return resolve(formatStatus({redirectStatus: redirectInfo.code, redirectedTo: redirectInfo.to}))
      }
      if (firstRedirect) {
        return resolve(formatStatus({status: code, redirectStatus: firstRedirect.code, redirectedTo: firstRedirect.to}))
      }
      resolve(formatStatus({status: code}))
    })
    req.on('timeout', () => { req.destroy(); resolve('TIMEOUT') })
    req.on('error', () => resolve('ERR'))
    req.end()
  })
}

async function readSitemapItems(leftOrigin, sitemapInput, mapPairs) {
  const url = /^https?:\/\//i.test(sitemapInput) ? sitemapInput : new URL(normalizePath(sitemapInput || '/sitemap.xml'), leftOrigin).href
  const xml = await fetchUrlText(url)
  if (/<sitemapindex[\s>]/i.test(xml)) {
    const subUrls = []
    const regex = /<loc>\s*([^<]+?)\s*<\/loc>/gi
    let m
    while ((m = regex.exec(xml)) !== null && subUrls.length < 15) subUrls.push(m[1].trim().replace(/&amp;/g, '&'))
    const parts = await Promise.all(subUrls.map((u) => fetchUrlText(u).catch(() => '')))
    return parsePageList(parts.join('\n'), mapPairs)
  }
  return parsePageList(xml, mapPairs)
}

function readJsonBody(request, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    request.on('data', (part) => {
      total += part.length
      if (total <= maxBytes) chunks.push(part)
    })
    request.on('end', () => {
      if (total > maxBytes) return reject(new Error('Payload too large'))
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch (err) { reject(err) }
    })
    request.on('error', reject)
  })
}

export function start(options) {
  const {
    left,
    right,
    singleSite = false,
    port,
    lan = false,
    map = [],
    initialPair = null,
    initialReview = null,
    reviewFile = null,
    screenshotsDir = 'screenshots',
    hideBanners = false,
    bannerSelectors = [],
  } = options

  const host = lan ? '0.0.0.0' : '127.0.0.1'
  let mapPairs = Array.isArray(map) ? [...map] : []
  let reviewState = initialReview && Array.isArray(initialReview.items)
    ? initialReview
    : {currentIndex: 0, items: []}
  let bannerState = {
    active: Boolean(hideBanners),
    selectors: [...bannerSelectors],
    css: bannerCss(bannerSelectors),
  }

  const devices = new Map()
  let lastPath = null
  let lastRightPath = null
  const write = (stream, message) => stream.write(`data: ${JSON.stringify(message)}\n\n`)
  const broadcast = (message, exceptId = null) => {
    for (const [id, stream] of devices) if (id !== exceptId) write(stream, message)
  }
  const hello = () => {
    for (const stream of devices.values()) {
      write(stream, {kind: 'hello', devices: devices.size, path: lastPath, rightPath: lastRightPath})
    }
  }

  const lastStatus = {left: null, right: null}
  const onStatus = (statusEvent) => {
    if (statusEvent.side) lastStatus[statusEvent.side] = statusEvent
    broadcast({kind: 'status', ...statusEvent})
  }

  const servers = [
    proxy(left, port + 1, host, {side: 'left', getBannerState: () => bannerState, onStatus}),
    proxy(right, port + 2, host, {side: 'right', getBannerState: () => bannerState, onStatus}),
  ]

  const leftLabel = singleSite ? `${left.host} (left)` : left.host
  const rightLabel = singleSite ? `${right.host} (right)` : right.host

  const renderViewerHtml = () => {
    const bootJson = JSON.stringify({
      singleSite,
      map: mapPairs,
      initialPair,
      review: reviewState,
      hideBanners: bannerState.active,
      bannerSelectors: bannerState.selectors,
    }).replaceAll('</script', '<\\/script')
    return VIEWER
      .replace('__BOOT_JSON__', bootJson)
      .replaceAll('LEFT_NAME', leftLabel)
      .replaceAll('RIGHT_NAME', rightLabel)
      .replace('LEFT_PORT', String(port + 1))
      .replace('RIGHT_PORT', String(port + 2))
  }

  const persistReview = () => {
    if (!reviewFile || !reviewState.items.length) return
    writeFileSync(path.resolve(reviewFile), JSON.stringify(reviewState, null, 2) + '\n', 'utf8')
  }

  const json = (response, code, payload) => {
    response.writeHead(code, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'})
    response.end(JSON.stringify(payload))
  }

  const viewer = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://viewer')

    if (url.pathname === '/__events') {
      const id = url.searchParams.get('id') || String(Math.random())
      response.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive'})
      devices.set(id, response)
      hello()
      for (const side of ['left', 'right']) {
        if (lastStatus[side]) write(response, {kind: 'status', ...lastStatus[side]})
      }
      request.on('close', () => { devices.delete(id); hello() })
      return
    }

    if (url.pathname === '/__say' && request.method === 'POST') {
      let message
      try { message = await readJsonBody(request, 16384) } catch { response.writeHead(204).end(); return }
      response.writeHead(204).end()
      if (!message || typeof message.kind !== 'string') return
      if (message.kind === 'input' && !isSafeInputField({tag: message.tag, type: message.inputType, name: message.name, id: message.fieldId})) {
        return
      }
      if (['path', 'goto', 'open'].includes(message.kind) && typeof message.path === 'string') {
        lastPath = message.path
        lastRightPath = typeof message.rightPath === 'string' ? message.rightPath : mappedPath(mapPairs, 'left', message.path)
      }
      if (message.kind === 'path') return
      broadcast(message, message.from)
      return
    }

    if (url.pathname === '/__banners-css' && request.method === 'POST') {
      try {
        const body = await readJsonBody(request, 65536)
        const extra = Array.isArray(body.selectors) ? body.selectors : []
        bannerState = {
          active: Boolean(body.active),
          selectors: [...new Set([...bannerSelectors, ...extra])],
          css: bannerCss([...bannerSelectors, ...extra]),
        }
        return json(response, 200, {active: bannerState.active, css: bannerState.css})
      } catch (err) {
        return json(response, 400, {error: err.message})
      }
    }

    if (url.pathname === '/__parse-pages' && request.method === 'POST') {
      try {
        const body = await readJsonBody(request, 1024 * 1024)
        return json(response, 200, {items: parsePageList(body.text || '', mapPairs)})
      } catch (err) {
        return json(response, 400, {error: err.message})
      }
    }

    if (url.pathname === '/__sitemap' && request.method === 'GET') {
      try {
        const items = await readSitemapItems(left.origin, url.searchParams.get('url') || '/sitemap.xml', mapPairs)
        return json(response, 200, {items})
      } catch (err) {
        return json(response, 502, {error: `Could not read sitemap: ${err.message}`})
      }
    }

    if (url.pathname === '/__review' && request.method === 'GET') {
      return json(response, 200, reviewState)
    }

    if (url.pathname === '/__review' && request.method === 'POST') {
      try {
        const body = await readJsonBody(request, 2 * 1024 * 1024)
        if (body && Array.isArray(body.items)) {
          reviewState = {
            currentIndex: Math.max(0, Number(body.currentIndex) || 0),
            items: body.items.map((it) => ({
              left: normalizePath(it.left),
              right: it.right ? normalizePath(it.right) : mappedPath(mapPairs, 'left', it.left),
              verdict: ['same', 'differs', 'broken', ''].includes(it.verdict) ? it.verdict : '',
              note: String(it.note ?? ''),
              leftStatus: String(it.leftStatus ?? ''),
              rightStatus: String(it.rightStatus ?? ''),
              screenshots: Array.isArray(it.screenshots) ? it.screenshots.map(String) : [],
            })),
          }
          persistReview()
        }
        return json(response, 200, {ok: true})
      } catch (err) {
        return json(response, 400, {error: err.message})
      }
    }

    if (url.pathname === '/__review.csv' && request.method === 'GET') {
      response.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="website-migrate-compare-review.csv"',
      })
      return response.end(exportReviewCsv(reviewState.items, mapPairs))
    }

    if (url.pathname === '/__review.md' && request.method === 'GET') {
      response.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': 'attachment; filename="website-migrate-compare-review.md"',
      })
      return response.end(exportReviewMarkdown(reviewState.items, mapPairs))
    }

    if (url.pathname === '/__check-status' && request.method === 'POST') {
      try {
        const body = await readJsonBody(request, 1024 * 1024)
        const list = Array.isArray(body.items) ? body.items : reviewState.items
        const results = new Array(list.length)
        const concurrency = 6
        let cursor = 0
        const worker = async () => {
          while (cursor < list.length) {
            const idx = cursor++
            const entry = list[idx]
            const lp = normalizePath(entry.left)
            const rp = entry.right ? normalizePath(entry.right) : mappedPath(mapPairs, 'left', lp)
            const [leftStatus, rightStatus] = await Promise.all([
              probeUrlStatus(left.origin, lp),
              probeUrlStatus(right.origin, rp),
            ])
            results[idx] = {left: lp, right: rp, leftStatus, rightStatus}
          }
        }
        await Promise.all(Array.from({length: Math.min(concurrency, list.length || 1)}, worker))
        return json(response, 200, {results})
      } catch (err) {
        return json(response, 400, {error: err.message})
      }
    }

    if (url.pathname === '/__screenshot' && request.method === 'POST') {
      try {
        const body = await readJsonBody(request, 25 * 1024 * 1024)
        const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.dataUrl || ''))
        if (!match) return json(response, 400, {error: 'Invalid PNG image data.'})
        const dir = path.resolve(screenshotsDir)
        mkdirSync(dir, {recursive: true})
        const name = screenshotFilename(body.path || '/', body.width || 'fit')
        const fullFile = path.join(dir, name)
        writeFileSync(fullFile, Buffer.from(match[1], 'base64'))
        const relFile = path.posix.join(path.basename(dir), name)
        return json(response, 200, {file: relFile})
      } catch (err) {
        return json(response, 500, {error: err.message})
      }
    }

    response.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'})
    response.end(renderViewerHtml())
  }).listen(port, host)

  servers.push(viewer)
  return servers
}

/** This computer's addresses on its networks, for the line a phone is opened with. */
const networkAddresses = () => Object.values(os.networkInterfaces()).flat().filter((entry) => entry && entry.family === 'IPv4' && !entry.internal).map((entry) => entry.address)

function loadDiskMap(mapFile) {
  if (mapFile) {
    const resolved = path.resolve(mapFile)
    if (!existsSync(resolved)) throw new Error(`Map file not found: ${mapFile}`)
    return parsePathMap(readFileSync(resolved, 'utf8'))
  }
  for (const candidate of ['website-migrate-compare.map.json', 'website-migrate-compare.map.csv']) {
    const resolved = path.resolve(candidate)
    if (existsSync(resolved)) return parsePathMap(readFileSync(resolved, 'utf8'))
  }
  return []
}

async function loadInitialReview(options, mapPairs) {
  const reviewPath = options.reviewFile ? path.resolve(options.reviewFile) : null
  if (reviewPath && existsSync(reviewPath)) {
    try {
      const saved = JSON.parse(readFileSync(reviewPath, 'utf8'))
      if (saved && Array.isArray(saved.items) && saved.items.length) return saved
    } catch {}
  }
  if (!options.pagesSource) return {currentIndex: 0, items: []}
  let items = []
  if (/^https?:\/\//i.test(options.pagesSource) || /\.xml$/i.test(options.pagesSource) && !existsSync(path.resolve(options.pagesSource))) {
    items = await readSitemapItems(options.left.origin, options.pagesSource, mapPairs)
  } else {
    const resolved = path.resolve(options.pagesSource)
    if (!existsSync(resolved)) throw new Error(`Pages file not found: ${options.pagesSource}`)
    items = parsePageList(readFileSync(resolved, 'utf8'), mapPairs)
  }
  return {
    currentIndex: 0,
    items: items.map((it) => ({...it, verdict: '', note: '', leftStatus: '', rightStatus: '', screenshots: []})),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) { console.log(USAGE); process.exit(0) }
  const file = path.resolve('website-migrate-compare.config.json')
  let options
  let mapPairs = []
  let cliPairs = []
  let initialReview = {currentIndex: 0, items: []}
  try {
    options = readOptions(argv, process.env, existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {})
    mapPairs = loadDiskMap(options.mapFile)
    cliPairs = parseCliPaths(options.paths, mapPairs)
    initialReview = await loadInitialReview(options, mapPairs)
  } catch (error) {
    if (argv.includes('--json')) console.log(JSON.stringify({error: error.message}))
    else console.error(`${error.message}\n\n${USAGE}`)
    process.exit(1)
  }

  if (options.fullPage) {
    try {
      const pairs = cliPairs.length
        ? cliPairs
        : initialReview.items.length
          ? initialReview.items
          : mapPairs.length
            ? mapPairs
            : [{left: '/', right: '/'}]
      const {rows, reportFile} = await runFullPage({
        leftOrigin: options.left.origin,
        rightOrigin: options.right.origin,
        pairs,
        outDir: options.screenshotsDir,
        viewportWidth: options.width,
        bannerStyle: options.hideBanners ? bannerCss(options.bannerSelectors) : '',
        embedSlider: options.embed,
      })
      if (options.json) {
        console.log(JSON.stringify({
          leftOrigin: options.left.origin,
          rightOrigin: options.right.origin,
          width: options.width,
          reportFile,
          rows,
        }, null, 2))
      } else {
        console.log(`Full-page comparison (${options.width} px), sorted worst first:`)
        for (const row of rows) {
          console.log(`  ${row.equalPercent.padStart(6)} equal  ${row.left} <-> ${row.right}`)
          console.log(`    together  ${row.togetherFile}`)
          console.log(`    diff      ${row.diffFile}`)
          console.log(`    slider    ${row.sliderFile}`)
        }
        console.log(`Report: ${reportFile}`)
      }
      process.exit(0)
    } catch (error) {
      if (options.json) console.log(JSON.stringify({error: error.message}))
      else console.error(error.message)
      process.exit(1)
    }
  }

  if (cliPairs.length > 1 && !initialReview.items.length) {
    initialReview = {
      currentIndex: 0,
      items: cliPairs.map((it) => ({...it, verdict: '', note: '', leftStatus: '', rightStatus: '', screenshots: []})),
    }
  }

  process.on('uncaughtException', (error) => {
    if (error.code !== 'EADDRINUSE') throw error
    console.error(`Port ${error.port} is in use: a viewer is probably running already (http://localhost:${options.port}/). Stop it first, or start this one elsewhere: --port ${options.port + 100}.`)
    process.exit(1)
  })
  start({...options, map: mapPairs, initialPair: cliPairs[0] || null, initialReview})
  console.log(`Website migrate compare: http://localhost:${options.port}/`)
  if (options.singleSite) {
    console.log(`  site   ${options.left.origin} (two widths: desktop & phone)`)
  } else {
    console.log(`  left   ${options.left.origin}\n  right  ${options.right.origin}`)
  }
  if (mapPairs.length) console.log(`  map    ${mapPairs.length} paired paths`)
  if (initialReview.items.length) console.log(`  pages  ${initialReview.items.length} pages loaded (at #${initialReview.currentIndex + 1})`)
  if (options.lan) {
    for (const address of networkAddresses()) console.log(`  other devices on this network: http://${address}:${options.port}/`)
    console.log('  Anyone on this network can browse both sites through this computer while it runs.')
  }
}
