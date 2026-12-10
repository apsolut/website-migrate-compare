// Full-page screenshots and pixel difference pictures using Node's own zlib for PNGs,
// and Playwright only when --full-page is asked for.
import {mkdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {deflateSync, inflateSync} from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([lenBuf, body, crcBuf])
}

function paethPredictor(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** Encode an 8-bit RGBA buffer (width * height * 4 bytes) into a PNG buffer. */
export function encodePng(width, height, rgba) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`)
  }
  if (rgba.length !== width * height * 4) {
    throw new Error(`Expected ${width * height * 4} RGBA bytes, got ${rgba.length}`)
  }
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0 // Filter type 0 (None)
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, rowStart + 1)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8  // bit depth
  ihdr[9] = 6  // color type: RGBA
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace: none
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Decode an 8-bit non-interlaced PNG buffer into {width, height, data: Uint8Array (RGBA)}. */
export function decodePng(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Not a valid PNG file.')
  }
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  let palette = null
  let alphaPalette = null
  const idatParts = []

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const data = buf.subarray(offset + 8, offset + 8 + length)
    offset += 12 + length
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'PLTE') {
      palette = data
    } else if (type === 'tRNS') {
      alphaPalette = data
    } else if (type === 'IDAT') {
      idatParts.push(data)
    } else if (type === 'IEND') {
      break
    }
  }

  if (!width || !height) throw new Error('PNG is missing IHDR dimensions.')
  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error(`Unsupported PNG format (bitDepth=${bitDepth}, interlace=${interlace}).`)
  }

  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 || colorType === 3 ? 1 : 0
  if (!channels) throw new Error(`Unsupported PNG color type: ${colorType}`)

  const bpp = channels
  const stride = width * bpp
  const inflated = inflateSync(Buffer.concat(idatParts))
  if (inflated.length < (stride + 1) * height) {
    throw new Error('PNG image data is truncated.')
  }

  const unfiltered = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)]
    const srcOffset = y * (stride + 1) + 1
    const dstOffset = y * stride
    const prevOffset = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const rawByte = inflated[srcOffset + x]
      const a = x >= bpp ? unfiltered[dstOffset + x - bpp] : 0
      const b = y > 0 ? unfiltered[prevOffset + x] : 0
      const c = (x >= bpp && y > 0) ? unfiltered[prevOffset + x - bpp] : 0
      let value = rawByte
      if (filter === 1) value = (rawByte + a) & 0xff
      else if (filter === 2) value = (rawByte + b) & 0xff
      else if (filter === 3) value = (rawByte + ((a + b) >> 1)) & 0xff
      else if (filter === 4) value = (rawByte + paethPredictor(a, b, c)) & 0xff
      else if (filter !== 0) throw new Error(`Unknown PNG filter type: ${filter}`)
      unfiltered[dstOffset + x] = value
    }
  }

  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const dst = i * 4
    if (colorType === 6) {
      const src = i * 4
      rgba[dst] = unfiltered[src]
      rgba[dst + 1] = unfiltered[src + 1]
      rgba[dst + 2] = unfiltered[src + 2]
      rgba[dst + 3] = unfiltered[src + 3]
    } else if (colorType === 2) {
      const src = i * 3
      rgba[dst] = unfiltered[src]
      rgba[dst + 1] = unfiltered[src + 1]
      rgba[dst + 2] = unfiltered[src + 2]
      rgba[dst + 3] = 255
    } else if (colorType === 4) {
      const src = i * 2
      rgba[dst] = rgba[dst + 1] = rgba[dst + 2] = unfiltered[src]
      rgba[dst + 3] = unfiltered[src + 1]
    } else if (colorType === 0) {
      rgba[dst] = rgba[dst + 1] = rgba[dst + 2] = unfiltered[i]
      rgba[dst + 3] = 255
    } else if (colorType === 3) {
      const idx = unfiltered[i]
      if (!palette || idx * 3 + 2 >= palette.length) throw new Error('Invalid PNG palette index.')
      rgba[dst] = palette[idx * 3]
      rgba[dst + 1] = palette[idx * 3 + 1]
      rgba[dst + 2] = palette[idx * 3 + 2]
      rgba[dst + 3] = alphaPalette && idx < alphaPalette.length ? alphaPalette[idx] : 255
    }
  }
  return {width, height, data: rgba}
}

/** Compare two decoded {width, height, data} RGBA images and produce a diff image + share of equal area. */
export function compareRgba(left, right, {threshold = 16} = {}) {
  const width = Math.max(left.width, right.width)
  const height = Math.max(left.height, right.height)
  const totalPixels = width * height
  const diffRgba = new Uint8Array(totalPixels * 4)
  let equalPixels = 0

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4
      const inLeft = x < left.width && y < left.height
      const inRight = x < right.width && y < right.height
      if (inLeft && inRight) {
        const li = (y * left.width + x) * 4
        const ri = (y * right.width + x) * 4
        const dr = Math.abs(left.data[li] - right.data[ri])
        const dg = Math.abs(left.data[li + 1] - right.data[ri + 1])
        const db = Math.abs(left.data[li + 2] - right.data[ri + 2])
        const da = Math.abs(left.data[li + 3] - right.data[ri + 3])
        if (dr <= threshold && dg <= threshold && db <= threshold && da <= threshold) {
          equalPixels++
          const gray = Math.round((left.data[li] * 0.299 + left.data[li + 1] * 0.587 + left.data[li + 2] * 0.114) * 0.25 + 190)
          diffRgba[out] = gray
          diffRgba[out + 1] = gray
          diffRgba[out + 2] = gray
          diffRgba[out + 3] = 255
          continue
        }
      }
      // Differing or extra-height pixel: vivid crimson highlight.
      diffRgba[out] = 230
      diffRgba[out + 1] = 25
      diffRgba[out + 2] = 75
      diffRgba[out + 3] = 255
    }
  }

  const diffPixels = totalPixels - equalPixels
  const equalShare = totalPixels === 0 ? 1 : equalPixels / totalPixels
  return {width, height, equalPixels, diffPixels, totalPixels, equalShare, diffRgba}
}

/** Compare two PNG buffers directly, returning {width, height, equalPixels, diffPixels, totalPixels, equalShare, diffPng}. */
export function diffPngs(leftPng, rightPng, options) {
  const result = compareRgba(decodePng(leftPng), decodePng(rightPng), options)
  return {
    width: result.width,
    height: result.height,
    equalPixels: result.equalPixels,
    diffPixels: result.diffPixels,
    totalPixels: result.totalPixels,
    equalShare: result.equalShare,
    diffPng: encodePng(result.width, result.height, result.diffRgba),
  }
}

/** Stitch two decoded {width, height, data} RGBA images side by side with a vertical divider. */
export function stitchSideBySideRgba(left, right, {gap = 4} = {}) {
  const width = left.width + gap + right.width
  const height = Math.max(left.height, right.height)
  const rgba = new Uint8Array(width * height * 4)

  // Fill neutral backdrop (#e9e9ee) for shorter-page padding, and dark divider (#21212b).
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4
      const isDivider = x >= left.width && x < left.width + gap
      rgba[idx] = isDivider ? 33 : 233
      rgba[idx + 1] = isDivider ? 33 : 233
      rgba[idx + 2] = isDivider ? 43 : 238
      rgba[idx + 3] = 255
    }
    if (y < left.height) {
      const srcStart = y * left.width * 4
      rgba.set(left.data.subarray(srcStart, srcStart + left.width * 4), y * width * 4)
    }
    if (y < right.height) {
      const srcStart = y * right.width * 4
      rgba.set(right.data.subarray(srcStart, srcStart + right.width * 4), (y * width + left.width + gap) * 4)
    }
  }
  return {width, height, data: rgba}
}

/** Stitch two PNG buffers side by side into a single combined PNG buffer. */
export function stitchSideBySidePng(leftPng, rightPng, options) {
  const stitched = stitchSideBySideRgba(decodePng(leftPng), decodePng(rightPng), options)
  return encodePng(stitched.width, stitched.height, stitched.data)
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/** Build a standalone interactive Before / After HTML slider comparing left, right and diff screenshots. */
export function buildBeforeAfterSliderHtml({
  leftLabel = 'Left (Before)',
  rightLabel = 'Right (After)',
  leftSrc,
  rightSrc,
  diffSrc = '',
  equalShare = 1,
  diffPixels = 0,
  viewportWidth = 1440,
}) {
  const pct = `${(Number(equalShare) * 100).toFixed(1)}%`
  const title = `${leftLabel} vs ${rightLabel}`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Before / After — ${escapeHtml(title)}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 13px/1.4 system-ui, sans-serif; color: #21212b; background: #e9e9ee; }
  header { position: sticky; top: 0; z-index: 20; display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; justify-content: space-between; padding: 8px 12px; background: #21212b; color: #fff; box-shadow: 0 1px 4px rgba(0,0,0,.2); }
  .meta { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; min-width: 0; }
  .pill { padding: 2px 7px; border-radius: 4px; background: #363646; font-size: 12px; white-space: nowrap; }
  .pill.good { background: #166534; color: #dcfce7; }
  .pill.warn { background: #92400e; color: #fef3c7; }
  .controls { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  button { padding: 4px 9px; border: 1px solid #525266; border-radius: 4px; background: #2c2c3a; color: #fff; font: inherit; cursor: pointer; }
  button.active { background: #fff; color: #21212b; border-color: #fff; font-weight: 600; }
  input[type=range] { width: 110px; vertical-align: middle; }
  main { max-width: ${Number(viewportWidth) || 1440}px; margin: 12px auto 32px; background: #fff; box-shadow: 0 2px 10px rgba(0,0,0,.12); }
  main.wide { max-width: 98vw; }
  .stage { position: relative; display: grid; user-select: none; overflow: hidden; --pos: 50%; --opacity: 0.5; }
  .stage img { grid-area: 1 / 1; width: 100%; height: auto; display: block; pointer-events: none; }
  .stage[data-mode=slider] #img-left { clip-path: inset(0 calc(100% - var(--pos)) 0 0); z-index: 2; }
  .stage[data-mode=slider] #img-diff { display: none; }
  .stage[data-mode=onion] #img-left { z-index: 1; }
  .stage[data-mode=onion] #img-right { z-index: 2; opacity: var(--opacity); }
  .stage[data-mode=onion] #img-diff, .stage[data-mode=onion] #divider { display: none; }
  .stage[data-mode=diff] #img-left, .stage[data-mode=diff] #img-right, .stage[data-mode=diff] #divider { display: none; }
  .stage[data-mode=diff] #img-diff { display: block; z-index: 2; }
  .stage[data-mode=side] { grid-template-columns: 1fr 1fr; gap: 4px; background: #21212b; }
  .stage[data-mode=side] #img-left, .stage[data-mode=side] #img-right { grid-area: auto; clip-path: none; opacity: 1; }
  .stage[data-mode=side] #img-diff, .stage[data-mode=side] #divider { display: none; }
  #divider { position: absolute; top: 0; bottom: 0; left: var(--pos); width: 2px; background: #2563eb; z-index: 5; transform: translateX(-1px); cursor: ew-resize; }
  #handle { position: sticky; top: 50vh; display: flex; align-items: center; justify-content: center; width: 34px; height: 34px; margin-left: -16px; border-radius: 50%; background: #2563eb; color: #fff; font-size: 12px; font-weight: 700; box-shadow: 0 2px 6px rgba(0,0,0,.35); }
  .corner-tag { position: absolute; top: 8px; z-index: 6; padding: 3px 8px; border-radius: 4px; background: rgba(33,33,43,.82); color: #fff; font-size: 11px; pointer-events: none; }
  .corner-left { left: 8px; }
  .corner-right { right: 8px; }
</style>
</head>
<body>
<header>
  <div class="meta">
    <strong>Before / After</strong>
    <span class="pill">Left: ${escapeHtml(leftLabel)}</span>
    <span class="pill">Right: ${escapeHtml(rightLabel)}</span>
    <span class="pill">${Number(viewportWidth) || 1440} px</span>
    <span class="pill ${Number(equalShare) >= 0.99 ? 'good' : 'warn'}">${pct} equal (${Number(diffPixels).toLocaleString('en-US')} diff px)</span>
  </div>
  <div class="controls">
    <button type="button" data-mode="slider" class="active">Slider [1]</button>
    <button type="button" data-mode="side">Side by side [2]</button>
    <button type="button" data-mode="onion">Onion [3]</button>
    ${diffSrc ? '<button type="button" data-mode="diff">Diff [4]</button>' : ''}
    <button type="button" id="blink-btn" title="Flip between left and right (x)">Blink [x]</button>
    <label style="font-size:12px">Split <input type="range" id="range" min="0" max="100" value="50"></label>
  </div>
</header>
<main id="frame">
  <div class="stage" id="stage" data-mode="slider">
    <span class="corner-tag corner-left">Left · ${escapeHtml(leftLabel)}</span>
    <span class="corner-tag corner-right">Right · ${escapeHtml(rightLabel)}</span>
    <img id="img-right" src="${escapeHtml(rightSrc)}" alt="Right screenshot">
    <img id="img-left" src="${escapeHtml(leftSrc)}" alt="Left screenshot">
    ${diffSrc ? `<img id="img-diff" src="${escapeHtml(diffSrc)}" alt="Difference picture">` : '<img id="img-diff" alt="" hidden>'}
    <div id="divider"><div id="handle">◀▶</div></div>
  </div>
</main>
<script>
  const stage = document.getElementById('stage')
  const frame = document.getElementById('frame')
  const range = document.getElementById('range')
  let mode = 'slider'
  let pos = 50
  let dragging = false
  let blinked = null

  function update() {
    stage.dataset.mode = mode
    frame.classList.toggle('wide', mode === 'side')
    const shown = blinked !== null ? blinked : pos
    stage.style.setProperty('--pos', shown + '%')
    stage.style.setProperty('--opacity', String(shown / 100))
    range.value = String(shown)
    for (const btn of document.querySelectorAll('[data-mode]')) {
      btn.classList.toggle('active', btn.dataset.mode === mode)
    }
  }
  function setFromClientX(clientX) {
    if (mode !== 'slider') return
    const rect = stage.getBoundingClientRect()
    pos = Math.max(0, Math.min(100, ((clientX - rect.left) / Math.max(1, rect.width)) * 100))
    blinked = null
    update()
  }
  stage.addEventListener('pointerdown', (e) => {
    if (mode !== 'slider') return
    dragging = true
    stage.setPointerCapture(e.pointerId)
    setFromClientX(e.clientX)
  })
  stage.addEventListener('pointermove', (e) => { if (dragging) setFromClientX(e.clientX) })
  stage.addEventListener('pointerup', () => { dragging = false })
  range.addEventListener('input', () => { pos = Number(range.value); blinked = null; update() })
  for (const btn of document.querySelectorAll('[data-mode]')) {
    btn.addEventListener('click', () => { mode = btn.dataset.mode; blinked = null; update() })
  }
  document.getElementById('blink-btn').addEventListener('click', () => {
    if (mode !== 'slider' && mode !== 'onion') mode = 'slider'
    blinked = blinked === 0 ? 100 : 0
    update()
  })
  addEventListener('keydown', (e) => {
    if (e.key === '1') { mode = 'slider'; blinked = null; update() }
    else if (e.key === '2') { mode = 'side'; blinked = null; update() }
    else if (e.key === '3') { mode = 'onion'; blinked = null; update() }
    else if (e.key === '4' && ${Boolean(diffSrc)}) { mode = 'diff'; blinked = null; update() }
    else if (e.key === 'x' || e.key === '\`') { document.getElementById('blink-btn').click() }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); pos = Math.max(0, pos - (e.shiftKey ? 10 : 2)); blinked = null; update() }
    else if (e.key === 'ArrowRight') { e.preventDefault(); pos = Math.min(100, pos + (e.shiftKey ? 10 : 2)); blinked = null; update() }
  })
  update()
</script>
</body>
</html>
`
}

function slugForPath(pagePath) {
  const clean = (pagePath || '/').replace(/^\/+/, '').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')
  return clean || 'home'
}

/** Format full-page comparison rows (already sorted worst first) as a Markdown summary table. */
export function formatFullPageReport(rows) {
  const header = [
    '| Equal area | Differing pixels | Left | Right | Side by side | Diff picture | Slider |',
    '|---|---|---|---|---|---|---|',
  ]
  const lines = rows.map((row) => {
    const pct = `${(row.equalShare * 100).toFixed(1)}%`
    return `| ${pct} | ${row.diffPixels} | \`${row.left}\` (${row.leftStatus ?? '-'}) | \`${row.right}\` (${row.rightStatus ?? '-'}) | \`${row.togetherFile || '-'}\` | \`${row.diffFile}\` | \`${row.sliderFile || '-'}\` |`
  })
  return [...header, ...lines].join('\n') + '\n'
}

/**
 * Capture full-page screenshots for a list of {left, right} path pairs, write left/right/diff PNGs,
 * and return rows sorted worst first (lowest equalShare first).
 * A custom `capturePair` function can be supplied in tests; otherwise Playwright is dynamically loaded.
 */
export async function runFullPage({
  leftOrigin,
  rightOrigin,
  pairs,
  outDir = 'screenshots',
  viewportWidth = 1440,
  bannerStyle = '',
  embedSlider = false,
  capturePair = null,
}) {
  const targets = pairs && pairs.length ? pairs : [{left: '/', right: '/'}]
  let closeBrowser = async () => {}
  let capture = capturePair

  if (!capture) {
    let playwright
    try {
      playwright = await import('playwright')
    } catch {
      throw new Error('Full-page screenshots need Playwright. Install it with "npm install playwright" and "npx playwright install chromium", or run without --full-page.')
    }
    const chromium = playwright.chromium || playwright.default?.chromium
    if (!chromium) throw new Error('Playwright was found, but chromium is unavailable.')
    const browser = await chromium.launch({headless: true})
    closeBrowser = () => browser.close()
    capture = async (leftUrl, rightUrl) => {
      const take = async (url) => {
        const context = await browser.newContext({viewport: {width: viewportWidth, height: 900}})
        const page = await context.newPage()
        try {
          const response = await page.goto(url, {waitUntil: 'networkidle', timeout: 45000})
          if (bannerStyle) await page.addStyleTag({content: bannerStyle}).catch(() => {})
          const png = await page.screenshot({fullPage: true, type: 'png'})
          return {png, status: response ? response.status() : 0}
        } finally {
          await context.close()
        }
      }
      const [l, r] = await Promise.all([take(leftUrl), take(rightUrl)])
      return {leftPng: l.png, rightPng: r.png, leftStatus: l.status, rightStatus: r.status}
    }
  }

  mkdirSync(outDir, {recursive: true})
  const rows = []
  try {
    for (let i = 0; i < targets.length; i++) {
      const pair = targets[i]
      const leftPath = pair.left.startsWith('/') ? pair.left : '/' + pair.left
      const rightPath = (pair.right || pair.left).startsWith('/') ? (pair.right || pair.left) : '/' + (pair.right || pair.left)
      const slug = `${String(i + 1).padStart(3, '0')}_${slugForPath(leftPath)}_${viewportWidth}px`
      const leftUrl = new URL(leftPath, leftOrigin).href
      const rightUrl = new URL(rightPath, rightOrigin).href
      const {leftPng, rightPng, leftStatus, rightStatus} = await capture(leftUrl, rightUrl, pair)
      const leftDecoded = decodePng(leftPng)
      const rightDecoded = decodePng(rightPng)
      const cmp = compareRgba(leftDecoded, rightDecoded)
      const diffPng = encodePng(cmp.width, cmp.height, cmp.diffRgba)
      const stitched = stitchSideBySideRgba(leftDecoded, rightDecoded)
      const togetherPng = encodePng(stitched.width, stitched.height, stitched.data)

      const leftName = `${slug}_left.png`
      const rightName = `${slug}_right.png`
      const diffName = `${slug}_diff.png`
      const togetherName = `${slug}_together.png`
      const sliderName = `${slug}_slider.html`

      const leftFile = path.join(outDir, leftName).replaceAll('\\', '/')
      const rightFile = path.join(outDir, rightName).replaceAll('\\', '/')
      const diffFile = path.join(outDir, diffName).replaceAll('\\', '/')
      const togetherFile = path.join(outDir, togetherName).replaceAll('\\', '/')
      const sliderFile = path.join(outDir, sliderName).replaceAll('\\', '/')

      writeFileSync(leftFile, leftPng)
      writeFileSync(rightFile, rightPng)
      writeFileSync(diffFile, diffPng)
      writeFileSync(togetherFile, togetherPng)

      const toDataUrl = (buf) => `data:image/png;base64,${Buffer.from(buf).toString('base64')}`
      const sliderHtml = buildBeforeAfterSliderHtml({
        leftLabel: leftUrl,
        rightLabel: rightUrl,
        leftSrc: embedSlider ? toDataUrl(leftPng) : `./${leftName}`,
        rightSrc: embedSlider ? toDataUrl(rightPng) : `./${rightName}`,
        diffSrc: embedSlider ? toDataUrl(diffPng) : `./${diffName}`,
        equalShare: cmp.equalShare,
        diffPixels: cmp.diffPixels,
        viewportWidth,
      })
      writeFileSync(sliderFile, sliderHtml, 'utf8')

      rows.push({
        left: leftPath,
        right: rightPath,
        leftUrl,
        rightUrl,
        leftStatus,
        rightStatus,
        equalShare: cmp.equalShare,
        equalPercent: `${(cmp.equalShare * 100).toFixed(1)}%`,
        equalPixels: cmp.equalPixels,
        diffPixels: cmp.diffPixels,
        totalPixels: cmp.totalPixels,
        width: cmp.width,
        height: cmp.height,
        leftFile,
        rightFile,
        togetherFile,
        diffFile,
        sliderFile,
      })
    }
  } finally {
    await closeBrowser()
  }

  // Sort worst first (lowest share of equal area first).
  rows.sort((a, b) => a.equalShare - b.equalShare)
  const reportFile = path.join(outDir, 'full-page-report.md').replaceAll('\\', '/')
  writeFileSync(reportFile, formatFullPageReport(rows), 'utf8')
  return {rows, reportFile}
}
