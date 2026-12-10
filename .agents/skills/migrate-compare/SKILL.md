---
name: website-migrate-compare
description: >-
  Compare two websites (such as staging vs production, or old CMS vs new CMS) or one site at
  two widths using website-migrate-compare.mjs. Use when the user asks to screenshot two pages together,
  visually compare pages, compute pixel differences, build an interactive before/after HTML
  slider for one or more URL paths (e.g. "/product"), audit a sitemap sorted worst-first, or
  launch the live synced website-migrate-compare proxy viewer.
---

# Website migrate compare — Agent Guide

`website-migrate-compare.mjs` compares two websites (e.g. staging on the left, production on the right) or one website at two widths.

## 1. Screenshot Together, Compare & Build a Before/After Slider (CLI Batch Mode)

Use `--slider` (or `--full-page`) with `--json` when the user asks to:
- Screenshot two pages together
- Visually compare `/product` (or a list of pages / sitemap) and report differences
- Create a before/after slider HTML for one or more pages

### Prerequisites check
`--slider` / `--full-page` loads `playwright` dynamically. If it fails saying Playwright is missing, install it (or ask the user first if your environment requires confirmation):
```bash
npm install --no-save playwright && npx playwright install chromium
```

### Single page or explicit pair (`--path`)
```bash
# Same path on both sites (or resolved through website-migrate-compare.map.json if present):
node website-migrate-compare.mjs https://staging.example.com https://www.example.com --path /product --slider --hide-banners --json

# Different path on left vs right inline:
node website-migrate-compare.mjs https://staging.example.com https://www.example.com --path /product:/platform --slider --hide-banners --json

# Mobile width (390 px) instead of default 1440 px, single portable HTML file (--embed):
node website-migrate-compare.mjs https://staging.example.com https://www.example.com --path /product --slider --width 390 --embed --json
```

### Multiple pages or whole sitemap (sorted worst first)
```bash
# Multiple paths:
node website-migrate-compare.mjs https://staging.example.com https://www.example.com --path /,/product,/pricing --slider --json

# Entire sitemap from the left site:
node website-migrate-compare.mjs https://staging.example.com https://www.example.com --pages /sitemap.xml --full-page --hide-banners --json
```

### Reading the JSON output & inspecting visuals
With `--json`, stdout returns:
- `reportFile`: Markdown summary table (`screenshots/full-page-report.md`), sorted **worst first** (lowest `equalShare` first).
- `rows[]`: For each page pair:
  - `equalPercent` / `equalShare` and `diffPixels`
  - `togetherFile`: **`*_together.png`** — both pages stitched side by side into one PNG. **View this image** (with your file/image reading tool) along with `diffFile` to describe visual layout, typography, or content differences to the user.
  - `diffFile`: **`*_diff.png`** — equal pixels faded gray, differing pixels highlighted in crimson.
  - `sliderFile`: **`*_slider.html`** — interactive Before / After drag slider (plus Side-by-Side, Onion Skin, Diff, and `x`-key Blink modes). Share this clickable path with the user.
  - `leftFile`, `rightFile`: individual full-page PNGs.

## 2. Live Interactive Viewer (Clicking Menus & Multi-Device Sync)

When the user wants to browse interactively, click menus live, use hover element measurements, or follow along on a phone:

```bash
# Two sites moving together on http://localhost:4600/
node website-migrate-compare.mjs https://staging.example.com https://www.example.com --path /product --hide-banners

# Same site at desktop (1440 px) and phone (390 px) widths:
node website-migrate-compare.mjs https://staging.example.com

# Allow a phone or tablet on the same Wi-Fi to follow:
node website-migrate-compare.mjs https://staging.example.com https://www.example.com --lan
```
