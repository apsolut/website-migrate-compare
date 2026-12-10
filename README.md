# Website migrate compare

Two websites in one window, half each, moving together. A scroll, a click, form typing or a change of page on one
side is repeated on the other. Other devices that open the viewer follow too, so a phone can mirror the desktop.

It is made for comparing a new build with the live site: staging on the left, production on the right. It runs as a
local proxy on your own machine: the two sites are fetched through Node, so no access to either system is needed and
neither site has to change. With `--lan` the viewer also answers other devices on the local network, so a phone can
follow the desktop and take over leading.

![Two sites moving together with a page review list and HTTP status badges](docs/viewer-review.png)

## Why it exists

Created while moving a website from one system to another (HubSpot to Sanity). When a site is rebuilt on a new
system, every page has to be held against the page it replaces: the same content, the same layout, the same
behaviour. Two browser windows drift apart after the first scroll. Here the old site and the new one stay on the
same page and at the same place, so a difference is seen the moment it is on screen. It needs no access to either
system and no change to either site: two addresses are enough.

## Start

Node 22 or newer. Nothing to install.

```
node website-migrate-compare.mjs https://staging.example.com https://www.example.com
```

Then open http://localhost:4600/. The viewer and the two site sides are served by one local Node proxy (ports 4600,
4601 and 4602); everything stays on your machine unless you turn on `--lan`.

| Option | What it does |
|---|---|
| first and second address, or `--left` and `--right` | the two sites |
| one address alone | the same site left and right, desktop width (1440 px) on one side and phone width (390 px) on the other |
| `--port 4600` | the viewer's port; the two sites use the next two (4601 and 4602) |
| `--lan` | also answer other devices on this network |
| `--path <path>` | open or compare specific paths (`--path /product`, `--path /product:/platform`, or `--path /a,/b`) |
| `--map <file>` | pair different paths between the two sites (`website-migrate-compare.map.json` or a two-column CSV) |
| `--pages <file or sitemap>` | load a list of paths or a sitemap address to review |
| `--review <file>` | where verdicts and notes are saved (default: `website-migrate-compare.review.json`) |
| `--hide-banners`, `--hide-selectors` | start with known cookie banners and pop-ups hidden, plus your own CSS selectors |
| `--full-page`, `--slider`, `--width 1440` | full-page screenshots, side-by-side picture, pixel-difference picture and standalone before/after HTML slider (`--embed` inlines images; `--json` prints JSON for agents) |
| `--help` | the short version of this table |

The same values can stand in `website-migrate-compare.config.json` in the folder you start it from (copy
`website-migrate-compare.config.example.json`), or in `MIGRATE_COMPARE_LEFT`, `MIGRATE_COMPARE_RIGHT`, `MIGRATE_COMPARE_PORT`,
`MIGRATE_COMPARE_LAN=1`, `MIGRATE_COMPARE_MAP`, `MIGRATE_COMPARE_PAGES`, `MIGRATE_COMPARE_REVIEW` and
`MIGRATE_COMPARE_HIDE_BANNERS=1`. If `website-migrate-compare.map.json` or `website-migrate-compare.map.csv` stands in the folder, it is
picked up automatically. The command line wins over the environment, the environment over the file.

On a computer whose network checks its https traffic with a certificate of its own, start Node with
`--use-system-ca`; `npm start -- <left> <right>` does.

## The bar on top

| Control | What it does |
|---|---|
| Left and right address and "Open" | opens that pair of pages on both sites (following the mapping file unless the right box is edited) |
| Show | both sites side by side, `overlay` (with an opacity slider, a blink key `x` and a difference blend where equal pixels turn black), or one site alone |
| Width | the page width each half is drawn at, scaled down to fit: 1920 px, 1440 px, 390 px, 1440 / 390 px, 1920 / 390 px, or as wide as it fits |
| Scroll | "same distance" in pixels, or "same share of the page" when the two pages differ in height |
| Move together | off: each half moves alone (otherwise scrolls, clicks, link changes and safe form typing are repeated) |
| Follow other devices | off: this device neither follows nor leads the others |
| Hide banners and `+` | hides known cookie banners and pop-ups on both sides, with a place to add your own CSS selectors |
| Measure | point at an element to see its position and size on both sides and the difference in pixels |
| Pages | work through a pasted page list or sitemap with the keyboard (`j`/`k` or arrows, `1`/`2`/`3` for same/differs/broken, `Enter` for a note), check HTTP statuses per side, and export CSV or Markdown |
| Screenshot | saves a PNG of what is on screen to `screenshots/` (asking browser tab permission once per session) and attaches it to the page's review entry |
| Status mark beside each site | shows the live HTTP status of each half (`200`, `301 → /target (200)`, `404`) |

![One site at desktop (1440 px) and phone (390 px) widths side by side](docs/desktop-and-phone.png)

## A phone that follows

```
node website-migrate-compare.mjs https://staging.example.com https://www.example.com --lan
```

The viewer prints the address to open on the phone (`http://192.168.x.x:4600/`). The phone opens the page the
desktop is on and follows its scrolling, clicks, form typing and page changes; it leads the same way. Each site gets
its own cookie jar on other devices too, so two sites with the same cookie name do not disturb each other.

With `--lan` anyone on the same network can browse both sites through this computer while the viewer runs. Use it
on a network you trust, and stop the viewer when you are done. Without `--lan` it answers this computer only.

## Full-page comparison, before/after slider and AI agents

When you want whole-page screenshots top to bottom, a stitched side-by-side picture, a pixel-difference picture and
an interactive before/after HTML slider:

```
npm install playwright
npx playwright install chromium
node website-migrate-compare.mjs https://staging.example.com https://www.example.com --path /product --slider --hide-banners
```

Or across an entire sitemap, sorted worst first:

```
node website-migrate-compare.mjs https://staging.example.com https://www.example.com --pages /sitemap.xml --full-page --json
```

Playwright is optional and loaded only behind `--full-page` / `--slider`; PNG decoding, side-by-side stitching and
pixel comparison run in Node's own modules. Each page gets `*_left.png`, `*_right.png`, `*_together.png` (both pages
side by side), `*_diff.png` and `*_slider.html` (draggable before/after slider with side-by-side view, onion skin, diff
and blink modes; add `--embed` for a single self-contained HTML file) in `screenshots/`, plus `full-page-report.md`.

An agent skill lives in `.agents/skills/migrate-compare/SKILL.md`, so an AI coding agent in this repo can run `--slider
--json` and inspect `*_together.png` and `*_diff.png` directly when you ask it to compare `/product` or build a
before/after slider.

![Standalone interactive before/after HTML slider](docs/before-after-slider.png)

## How it works

A browser lets no page reach into a frame of another site. So each site is served through a small local proxy that
adds one script to every HTML page. The script tells the viewer what happened (scrolled, clicked, typed, hovered,
opened a page) and does what the viewer asks. Devices hear each other through the viewer's server. Nothing is stored
on disk unless you ask for a review list or a screenshot, and only the browser's own requests are sent on.

A sign-in page works as usual: sign in inside the half that asks for it. Password fields, secrets, file inputs and
form submissions are never mirrored or sent on. The proxy removes what would keep the page out of a frame
(`X-Frame-Options`, the content security policy) and makes each site's cookies work in isolation.

## Limits

- A frame of another service inside a page (a chat, a video player, a banner inside a third-party frame that cannot
  be hidden by CSS on the outer page) is not mirrored inside the frame: hide it with `Hide banners` or close it on
  each side.
- A click or hover measurement is matched on the control with the same tag and words (or field name), or at the same
  place when it has none. On two pages built differently it can land on another control.
- A site that checks its own address in script, or signs in through another site, may not work through the proxy.
- A background tab of a browser may follow with a delay.

## Tests

```
npm test
```
