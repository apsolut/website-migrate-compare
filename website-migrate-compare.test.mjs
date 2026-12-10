// node --test website-migrate-compare.test.mjs
import {test} from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {deflateSync} from 'node:zlib'
import {
  bannerCss,
  buildBeforeAfterSliderHtml,
  decodePng,
  diffPngs,
  encodePng,
  exportReviewCsv,
  exportReviewMarkdown,
  formatStatus,
  isLoopbackHost,
  isSafeInputField,
  localCookie,
  localPage,
  mappedPath,
  measureDiff,
  parseCliPaths,
  parsePageList,
  parsePathMap,
  readOptions,
  runFullPage,
  screenshotFilename,
  start,
  stitchSideBySidePng,
  unprefixCookies,
} from './website-migrate-compare.mjs'

test('two bare addresses are the left and the right site', () => {
  const options = readOptions(['https://a.example', 'https://b.example'])
  assert.equal(options.left.origin, 'https://a.example')
  assert.equal(options.right.origin, 'https://b.example')
  assert.equal(options.singleSite, false)
  assert.equal(options.port, 4600)
  assert.equal(options.lan, false)
})

test('one address alone opens the same site on both sides for two widths', () => {
  const options = readOptions(['https://a.example'])
  assert.equal(options.left.origin, 'https://a.example')
  assert.equal(options.right.origin, 'https://a.example')
  assert.equal(options.singleSite, true)
})

test('a named address wins over a bare one, the environment and the config file', () => {
  const options = readOptions(
    ['--left', 'https://named.example', 'https://bare.example', '--port', '4700', '--lan', '--hide-banners', '--hide-selectors', '.promo, #popup'],
    {MIGRATE_COMPARE_RIGHT: 'https://env.example'},
    {left: 'https://file.example', right: 'https://file-right.example'},
  )
  assert.equal(options.left.host, 'named.example')
  // The one bare address is the left one's stand-in; the right side comes from the environment.
  assert.equal(options.right.host, 'env.example')
  assert.equal(options.singleSite, false)
  assert.equal(options.port, 4700)
  assert.equal(options.lan, true)
  assert.equal(options.hideBanners, true)
  assert.deepEqual(options.bannerSelectors, ['.promo', '#popup'])
})

test('the config file alone is enough', () => {
  const options = readOptions([], {}, {left: 'http://localhost:3000', right: 'https://www.example.com', port: 4800})
  assert.equal(options.left.origin, 'http://localhost:3000')
  assert.equal(options.port, 4800)
})

test('CLI --path, --slider, --embed and --json options parse single paths, pairs and URLs cleanly', () => {
  const opts = readOptions([
    'https://staging.example.com',
    'https://www.example.com',
    '--path', '/product:/platform',
    '--path', '/pricing,/about',
    '--slider',
    '--embed',
    '--json',
  ])
  assert.equal(opts.slider, true)
  assert.equal(opts.fullPage, true)
  assert.equal(opts.embed, true)
  assert.equal(opts.json, true)

  const map = parsePathMap('{"/about": "/about-us"}')
  const pairs = parseCliPaths([...opts.paths, 'https://staging.example.com:3000/docs?next=/home', '/old->/new'], map)
  assert.deepEqual(pairs, [
    {left: '/product', right: '/platform'},
    {left: '/pricing', right: '/pricing'},
    {left: '/about', right: '/about-us'},
    {left: '/docs?next=/home', right: '/docs?next=/home'},
    {left: '/old', right: '/new'},
  ])
})

test('a missing site, a wrong address and a wrong port are refused in plain words', () => {
  assert.throws(() => readOptions([]), /At least one address/)
  assert.throws(() => readOptions(['--right', 'https://b.example']), /--left is needed/)
  assert.throws(() => readOptions(['--left', 'a.example', '--right', 'https://b.example']), /not an address/)
  assert.throws(() => readOptions(['--left', 'ftp://a.example', '--right', 'https://b.example']), /only http and https/)
  assert.throws(() => readOptions(['https://a.example', 'https://b.example', '--port', '80']), /--port/)
})

test('path mappings parse from JSON and CSV and pair different addresses both ways', () => {
  const fromJson = parsePathMap(JSON.stringify({'/product': '/platform', 'pricing': 'https://www.example.com/plans'}))
  assert.deepEqual(fromJson, [
    {left: '/product', right: '/platform'},
    {left: '/pricing', right: '/plans'},
  ])

  const fromCsv = parsePathMap('left,right\n# moved pages\n/blog/new-post, /news/old-post\n"/a,1", "/b,2"')
  assert.deepEqual(fromCsv, [
    {left: '/blog/new-post', right: '/news/old-post'},
    {left: '/a,1', right: '/b,2'},
  ])

  assert.equal(mappedPath(fromJson, 'left', '/product'), '/platform')
  assert.equal(mappedPath(fromJson, 'right', '/platform'), '/product')
  assert.equal(mappedPath(fromJson, 'left', '/product?tab=faq#top'), '/platform?tab=faq#top')
  assert.equal(mappedPath(fromJson, 'left', '/contact'), '/contact')
})

test('page lists parse from plain paths, pairs or sitemaps and export as CSV and Markdown', () => {
  const map = parsePathMap('{"/product": "/platform"}')
  const fromLines = parsePageList('/\nhttps://staging.example.com/product\n/custom-left, /custom-right\n/product', map)
  assert.deepEqual(fromLines, [
    {left: '/', right: '/'},
    {left: '/product', right: '/platform'},
    {left: '/custom-left', right: '/custom-right'},
  ])

  const fromXml = parsePageList('<urlset><url><loc>https://staging.example.com/</loc></url><url><loc>https://staging.example.com/product</loc></url></urlset>', map)
  assert.deepEqual(fromXml, [
    {left: '/', right: '/'},
    {left: '/product', right: '/platform'},
  ])

  const rows = [
    {left: '/product', right: '/platform', verdict: 'differs', leftStatus: '200', rightStatus: '301 → /platform (200)', note: 'Grid is 80 px off, see "hero"', screenshots: ['screenshots/p.png']},
  ]
  const csv = exportReviewCsv(rows)
  assert.match(csv, /^left,right,verdict,left_status,right_status,note,screenshots\n/)
  assert.match(csv, /\/product,\/platform,differs,200,301 → \/platform \(200\),"Grid is 80 px off, see ""hero""",screenshots\/p\.png/)

  const md = exportReviewMarkdown(rows)
  assert.match(md, /\| Left \| Right \| Verdict \|/)
  assert.match(md, /\| \/product \| \/platform \| differs \| 200 \| 301 → \/platform \(200\) \| Grid is 80 px off, see "hero" \| screenshots\/p\.png \|/)
})

test('screenshot file names, banner styles, status labels and hover measurements are pure and safe', () => {
  const name = screenshotFilename('/blog/hello-world?x=1', '1440px', new Date('2026-12-10T15:30:45.123Z'))
  assert.equal(name, 'blog_hello-world_x_1_1440px_2026-12-10T15-30-45.png')
  assert.equal(screenshotFilename('/', '1920/390px', new Date('2026-12-10T00:00:00Z')), 'home_1920390px_2026-12-10T00-00-00.png')

  const css = bannerCss(['.my-banner', 'bad{rule}'])
  assert.match(css, /#onetrust-consent-sdk \{ display: none !important;/)
  assert.match(css, /\.my-banner \{ display: none !important;/)
  assert.doesNotMatch(css, /bad/)

  assert.equal(formatStatus({status: 200}), '200')
  assert.equal(formatStatus({status: 404}), '404')
  assert.equal(formatStatus({status: 200, redirectStatus: 301, redirectedTo: '/new'}), '301 → /new (200)')

  const diff = measureDiff({x: 100, y: 200, width: 320, height: 48}, {x: 100, y: 280, width: 316, height: 48})
  assert.deepEqual(diff, {
    left: {x: 100, y: 200, width: 320, height: 48},
    right: {x: 100, y: 280, width: 316, height: 48},
    dx: 0,
    dy: 80,
    dw: -4,
    dh: 0,
  })
})

test('form typing allows normal inputs and strictly refuses passwords, secrets, files and submits', () => {
  assert.equal(isSafeInputField({tag: 'INPUT', type: 'text', name: 'search'}), true)
  assert.equal(isSafeInputField({tag: 'INPUT', type: 'email', name: 'email'}), true)
  assert.equal(isSafeInputField({tag: 'TEXTAREA', name: 'comment'}), true)
  assert.equal(isSafeInputField({tag: 'SELECT', name: 'country'}), true)

  assert.equal(isSafeInputField({tag: 'INPUT', type: 'password', name: 'p'}), false)
  assert.equal(isSafeInputField({tag: 'INPUT', type: 'text', autocomplete: 'current-password'}), false)
  assert.equal(isSafeInputField({tag: 'INPUT', type: 'text', name: 'user_password'}), false)
  assert.equal(isSafeInputField({tag: 'INPUT', type: 'text', id: 'api_token'}), false)
  assert.equal(isSafeInputField({tag: 'INPUT', type: 'submit'}), false)
  assert.equal(isSafeInputField({tag: 'INPUT', type: 'file'}), false)
  assert.equal(isSafeInputField({tag: 'DIV'}), false)
})

test('a cookie of the site works on the local address and stays in its own jar on other devices', () => {
  assert.equal(localCookie('id=1; Path=/; Domain=.example.com; Secure; HttpOnly; SameSite=None'), 'id=1; Path=/; HttpOnly; SameSite=Lax')
  assert.equal(localCookie('session=abc; Path=/; Secure', '__sbs_left_'), '__sbs_left_session=abc; Path=/')

  assert.equal(isLoopbackHost('localhost:4601'), true)
  assert.equal(isLoopbackHost('127.0.0.1:4602'), true)
  assert.equal(isLoopbackHost('192.168.1.25:4601'), false)

  const phoneHeader = '__sbs_left_session=left123; __sbs_right_session=right999; theme=dark'
  assert.equal(unprefixCookies(phoneHeader, '__sbs_left_'), 'theme=dark; session=left123')
  assert.equal(unprefixCookies(phoneHeader, '__sbs_right_'), 'theme=dark; session=right999')
})

test('a page keeps its own links inside the proxy and gets the script once', () => {
  const page = localPage('<html><head><title>x</title></head><body><a href="https://www.example.com/about">a</a><a href="https://www.example.com">h</a><a href="https://other.example/">o</a></body></html>', 'https://www.example.com')
  assert.match(page, /<head><script src="\/__migrate-compare\.js"><\/script><title>/)
  assert.match(page, /href="\/about"/)
  assert.match(page, /href="\/">h/)
  assert.match(page, /href="https:\/\/other\.example\/"/)
  assert.match(localPage('<p>no head</p>', 'https://www.example.com'), /^<script src="\/__migrate-compare\.js"><\/script><p>/)
})

test('pure-Node PNG codec and full-page comparison compute equal area and sort worst first', async () => {
  const makeSolidPng = (w, h, [r, g, b, a = 255]) => {
    const rgba = new Uint8Array(w * h * 4)
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = r
      rgba[i * 4 + 1] = g
      rgba[i * 4 + 2] = b
      rgba[i * 4 + 3] = a
    }
    return encodePng(w, h, rgba)
  }

  const white = makeSolidPng(10, 10, [255, 255, 255])
  const decoded = decodePng(white)
  assert.equal(decoded.width, 10)
  assert.equal(decoded.height, 10)
  assert.equal(decoded.data[0], 255)

  // Half matching (top 5 rows white), half differing (bottom 5 rows black).
  const halfRgba = new Uint8Array(10 * 10 * 4)
  for (let i = 0; i < 100; i++) {
    const c = i < 50 ? 255 : 0
    halfRgba[i * 4] = halfRgba[i * 4 + 1] = halfRgba[i * 4 + 2] = c
    halfRgba[i * 4 + 3] = 255
  }
  const half = encodePng(10, 10, halfRgba)
  const diff = diffPngs(white, half)
  assert.equal(diff.equalShare, 0.5)
  assert.equal(diff.diffPixels, 50)
  assert.equal(decodePng(diff.diffPng).width, 10)

  // Decode an RGB (colorType 2) PNG using all 5 scanline filter types (0..4).
  const width = 2, height = 5, stride = width * 3
  const rawFiltered = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    rawFiltered[y * (stride + 1)] = y // filter 0, 1, 2, 3, 4
    for (let x = 0; x < stride; x++) rawFiltered[y * (stride + 1) + 1 + x] = 40
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0)
    const crc = Buffer.alloc(4)
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2
  const rgbFilteredPng = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rawFiltered)), chunk('IEND', Buffer.alloc(0))])
  const rgbDecoded = decodePng(rgbFilteredPng)
  assert.equal(rgbDecoded.width, 2)
  assert.equal(rgbDecoded.height, 5)
  assert.equal(rgbDecoded.data[3], 255)

  // Side-by-side stitched PNG places left and right next to a 4px divider.
  const together = stitchSideBySidePng(white, half, {gap: 4})
  const togetherDecoded = decodePng(together)
  assert.equal(togetherDecoded.width, 10 + 4 + 10)
  assert.equal(togetherDecoded.height, 10)

  // Standalone before/after HTML slider builds clean HTML and valid client JavaScript.
  const sliderHtml = buildBeforeAfterSliderHtml({
    leftLabel: 'https://staging.example.com/product',
    rightLabel: 'https://www.example.com/product',
    leftSrc: './left.png',
    rightSrc: './right.png',
    diffSrc: './diff.png',
    equalShare: 0.75,
    diffPixels: 25,
    viewportWidth: 1440,
  })
  assert.match(sliderHtml, /Before \/ After/)
  assert.match(sliderHtml, /75\.0% equal/)
  const sliderScript = /<script>([\s\S]*?)<\/script>/.exec(sliderHtml)
  assert.ok(sliderScript)
  assert.doesNotThrow(() => new Function(sliderScript[1]))

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sbs-fullpage-'))
  try {
    const {rows, reportFile} = await runFullPage({
      leftOrigin: 'https://left.example',
      rightOrigin: 'https://right.example',
      pairs: [{left: '/good', right: '/good'}, {left: '/bad', right: '/bad'}],
      outDir: tmpDir,
      viewportWidth: 800,
      embedSlider: true,
      capturePair: async (leftUrl) => ({
        leftPng: white,
        rightPng: leftUrl.endsWith('/good') ? white : half,
        leftStatus: 200,
        rightStatus: 200,
      }),
    })
    assert.equal(rows.length, 2)
    // Sorted worst first: /bad (50% equal) comes before /good (100% equal).
    assert.equal(rows[0].left, '/bad')
    assert.equal(rows[0].equalShare, 0.5)
    assert.equal(rows[1].left, '/good')
    assert.equal(rows[1].equalShare, 1)
    assert.equal(existsSync(rows[0].diffFile), true)
    assert.equal(existsSync(rows[0].togetherFile), true)
    assert.equal(existsSync(rows[0].sliderFile), true)
    assert.match(readFileSync(rows[0].sliderFile, 'utf8'), /data:image\/png;base64,/)
    assert.match(readFileSync(reportFile, 'utf8'), /50\.0%.*\/bad/)
  } finally {
    rmSync(tmpDir, {recursive: true, force: true})
  }
})

test('proxy, viewer scripts, cookie jars, status checks, reviews, sitemaps and screenshots work end to end', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sbs-e2e-'))
  const reviewFile = path.join(tmpDir, 'review.json')
  const shotsDir = path.join(tmpDir, 'screenshots')

  const leftReceivedCookies = []
  const rightReceivedCookies = []

  const leftSite = http.createServer((request, response) => {
    if (request.url === '/sitemap.xml') {
      response.writeHead(200, {'content-type': 'application/xml'})
      return response.end('<urlset><url><loc>http://127.0.0.1:4991/</loc></url><url><loc>http://127.0.0.1:4991/moved</loc></url></urlset>')
    }
    if (request.url === '/old') {
      response.writeHead(301, {location: '/any'})
      return response.end()
    }
    if (request.url === '/missing') {
      response.writeHead(404, {'content-type': 'text/html'})
      return response.end('<html><body>missing</body></html>')
    }
    if (request.headers.cookie) leftReceivedCookies.push(request.headers.cookie)
    response.writeHead(200, {
      'content-type': 'text/html',
      'x-frame-options': 'DENY',
      'content-security-policy': "frame-ancestors 'none'",
      'set-cookie': ['a=1; Secure; Domain=site.example'],
    })
    response.end('<html><head></head><body>hello left</body></html>')
  })

  const rightSite = http.createServer((request, response) => {
    if (request.headers.cookie) rightReceivedCookies.push(request.headers.cookie)
    if (request.url === '/missing') {
      response.writeHead(404, {'content-type': 'text/plain'})
      return response.end('not here')
    }
    response.writeHead(200, {
      'content-type': 'text/html',
      'set-cookie': ['a=2; Secure; Domain=right.example'],
    })
    response.end('<html><head></head><body>hello right</body></html>')
  })

  await new Promise((done) => leftSite.listen(4991, '127.0.0.1', done))
  await new Promise((done) => rightSite.listen(4995, '127.0.0.1', done))

  const servers = start({
    left: new URL('http://127.0.0.1:4991'),
    right: new URL('http://127.0.0.1:4995'),
    port: 4992,
    lan: false,
    map: [{left: '/moved', right: '/new-place'}],
    reviewFile,
    screenshotsDir: shotsDir,
    hideBanners: true,
  })

  try {
    await new Promise((done) => setTimeout(done, 150))

    // Nothing is stored on disk before the user asks for it.
    assert.equal(existsSync(reviewFile), false)
    assert.equal(existsSync(shotsDir), false)

    const answer = await fetch('http://127.0.0.1:4993/any')
    assert.equal(answer.headers.get('x-frame-options'), null)
    assert.equal(answer.headers.get('content-security-policy'), null)
    assert.equal(answer.headers.get('set-cookie'), 'a=1')
    const htmlBody = await answer.text()
    assert.match(htmlBody, /__migrate-compare\.js/)
    assert.match(htmlBody, /__migrate-compare-banners\.css/)

    // Both client scripts parse as valid JavaScript.
    const injectedJs = await (await fetch('http://127.0.0.1:4993/__migrate-compare.js')).text()
    assert.match(injectedJs, /sideBySide/)
    assert.doesNotThrow(() => new Function(injectedJs))

    const viewerHtml = await (await fetch('http://127.0.0.1:4992/')).text()
    assert.match(viewerHtml, /Follow other devices/)
    assert.match(viewerHtml, /id="right-path"/)
    assert.match(viewerHtml, /value="overlay"/)
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(viewerHtml)
    assert.ok(scriptMatch)
    assert.doesNotThrow(() => new Function(scriptMatch[1]))

    // On a non-loopback Host header (such as a phone over LAN), left and right get isolated cookie jars.
    // (Use http.request because WHATWG fetch forbids overriding the Host header.)
    const lanGet = (port, headers) => new Promise((resolve, reject) => {
      http.get({hostname: '127.0.0.1', port, path: '/any', headers}, (res) => {
        res.resume()
        res.on('end', () => resolve(res.headers))
      }).on('error', reject)
    })
    const lanHeadersLeft = await lanGet(4993, {host: '192.168.1.50:4993', cookie: '__sbs_left_a=fromLeft; __sbs_right_a=fromRight'})
    assert.deepEqual(lanHeadersLeft['set-cookie'], ['__sbs_left_a=1'])
    const lanHeadersRight = await lanGet(4994, {host: '192.168.1.50:4994', cookie: '__sbs_left_a=fromLeft; __sbs_right_a=fromRight'})
    assert.deepEqual(lanHeadersRight['set-cookie'], ['__sbs_right_a=2'])
    assert.deepEqual(leftReceivedCookies, ['a=fromLeft'])
    assert.deepEqual(rightReceivedCookies, ['a=fromRight'])

    // Device "one" listens; device "two" scrolls and types; unsafe password input is dropped by server.
    const heard = {one: [], two: [], three: []}
    const listen = async (id) => {
      const stream = await fetch(`http://127.0.0.1:4992/__events?id=${id}`)
      const reader = stream.body.getReader()
      ;(async () => { for (;;) { const {done, value} = await reader.read(); if (done) return; heard[id].push(Buffer.from(value).toString()) } })().catch(() => {})
      return reader
    }
    const readers = [await listen('one'), await listen('two')]
    await fetch('http://127.0.0.1:4992/__say', {method: 'POST', body: JSON.stringify({kind: 'scroll', y: 300, share: 0.5, from: 'two'})})
    await fetch('http://127.0.0.1:4992/__say', {method: 'POST', body: JSON.stringify({kind: 'input', tag: 'INPUT', inputType: 'text', name: 'q', value: 'hello', from: 'two'})})
    await fetch('http://127.0.0.1:4992/__say', {method: 'POST', body: JSON.stringify({kind: 'input', tag: 'INPUT', inputType: 'password', name: 'pwd', value: 'top-secret', from: 'two'})})
    await fetch('http://127.0.0.1:4992/__say', {method: 'POST', body: JSON.stringify({kind: 'path', path: '/moved', from: 'two'})})
    await new Promise((done) => setTimeout(done, 150))

    const oneLog = heard.one.join('')
    assert.match(oneLog, /"kind":"scroll","y":300/)
    assert.match(oneLog, /"kind":"input".*"value":"hello"/)
    assert.doesNotMatch(oneLog, /top-secret/)
    assert.doesNotMatch(heard.two.join(''), /"kind":"scroll"/)
    assert.doesNotMatch(oneLog, /"kind":"path"/)

    // Late-joining device gets both mapped paths.
    const late = await listen('three')
    await new Promise((done) => setTimeout(done, 150))
    const threeLog = heard.three.join('')
    assert.match(threeLog, /"path":"\/moved"/)
    assert.match(threeLog, /"rightPath":"\/new-place"/)

    // Sitemap reading, batch status checking, review saving and screenshot saving.
    const sitemapRes = await (await fetch('http://127.0.0.1:4992/__sitemap?url=/sitemap.xml')).json()
    assert.deepEqual(sitemapRes.items, [
      {left: '/', right: '/'},
      {left: '/moved', right: '/new-place'},
    ])

    const statusRes = await (await fetch('http://127.0.0.1:4992/__check-status', {
      method: 'POST',
      body: JSON.stringify({items: [{left: '/old', right: '/any'}, {left: '/missing', right: '/missing'}]}),
    })).json()
    assert.equal(statusRes.results[0].leftStatus, '301 → /any (200)')
    assert.equal(statusRes.results[0].rightStatus, '200')
    assert.equal(statusRes.results[1].leftStatus, '404')
    assert.equal(statusRes.results[1].rightStatus, '404')

    await fetch('http://127.0.0.1:4992/__review', {
      method: 'POST',
      body: JSON.stringify({
        currentIndex: 1,
        items: [{left: '/', right: '/', verdict: 'same', note: ''}, {left: '/moved', right: '/new-place', verdict: 'differs', note: 'check title'}],
      }),
    })
    assert.equal(existsSync(reviewFile), true)
    assert.match(await (await fetch('http://127.0.0.1:4992/__review.csv')).text(), /\/moved,\/new-place,differs/)
    assert.match(await (await fetch('http://127.0.0.1:4992/__review.md')).text(), /\| \/moved \| \/new-place \| differs \|/)

    // Live proxy status marks (redirect followed by 200, and 404) are broadcast to connected viewers.
    await fetch('http://127.0.0.1:4993/old', {headers: {accept: 'text/html'}})
    await fetch('http://127.0.0.1:4994/missing', {headers: {accept: 'text/html'}})
    await new Promise((done) => setTimeout(done, 150))
    const statusLog = heard.one.join('')
    assert.match(statusLog, /"kind":"status","side":"left".*"301 → \/any \(200\)"/)
    assert.match(statusLog, /"kind":"status","side":"right".*"label":"404"/)

    const tinyPng = encodePng(2, 2, new Uint8Array(16).fill(200))
    const shotRes = await (await fetch('http://127.0.0.1:4992/__screenshot', {
      method: 'POST',
      body: JSON.stringify({path: '/moved', width: '1440px', dataUrl: `data:image/png;base64,${tinyPng.toString('base64')}`}),
    })).json()
    assert.match(shotRes.file, /^screenshots\/moved_1440px_/)
    assert.equal(existsSync(path.join(tmpDir, shotRes.file)), true)

    for (const reader of [...readers, late]) await reader.cancel()
  } finally {
    for (const server of [...servers, leftSite, rightSite]) { server.closeAllConnections?.(); server.close() }
    rmSync(tmpDir, {recursive: true, force: true})
  }
})
