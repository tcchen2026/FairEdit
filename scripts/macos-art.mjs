// Generate checked-in Finder artwork. Packaging itself does not need a browser.
import { mkdir, readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'

const frontend = 'node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2'
const font = (await readFile(frontend)).toString('base64')
const logo = await readFile('src-tauri/icons/icon.svg', 'utf8')
const dmg = 'packaging/macos/dmg'
const illustration = `
<style>
  @font-face {font-family: Inter; src: url(data:font/woff2;base64,${font}) format('woff2'); font-weight: 100 900}
  body {margin: 0; font-family: Inter, sans-serif; color: #23374d}
  main {position: relative; height: 100%; background:
    radial-gradient(ellipse at 48% 36%, #fff 3%, transparent 72%),
    linear-gradient(116deg, #e3f1ff, #f6faff 42%, #effaff 72%, #dcf3fa)}
  svg {position: absolute}
  p {position:absolute; width:100%; top:290px; margin:0; text-align:center;
    font-size:19px; font-weight:425; letter-spacing:-.45px; color:#425c75}
  strong {color:#142d48; font-weight:640}
</style>
<main>
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 660 380">
    <defs>
      <linearGradient id="arrow">
        <stop stop-color="#8ec6fc"/><stop offset="1" stop-color="#1979dc"/>
      </linearGradient>
    </defs>
    <g fill="none" stroke-linecap="round" stroke-linejoin="round">
      <path d="M -38 107 L 105 -36 M -24 138 L 150 -36 M 529 420 L 714 235 M 576 420 L 731 265"
            stroke="#a9d8fb" opacity=".24" stroke-width="18"/>
      <path d="M 289 145 H371 M 353 126 L 372 145 L 353 164" stroke="url(#arrow)" stroke-width="6"/>
    </g>
  </svg>
  <p>Drag <strong>FairEdit</strong> to <strong>Applications</strong></p>
</main>`

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || '/usr/bin/chromium' })
try {
  for (const scale of [1, 2]) {
    const page = await browser.newPage({ viewport: { width: 660, height: 380 }, deviceScaleFactor: scale })
    await page.setContent(illustration)
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: `${dmg}/background${scale === 2 ? '@2x' : ''}.png` })
    if (scale === 1) {
      // Approximate placement for review on non-Mac hosts. Finder supplies
      // both live icons and their labels on the actual volume.
      await mkdir('tmp/review', { recursive: true })
      await page.setContent(
        illustration +
          `
        <style>
          figure {position:absolute; top:81px; text-align:center; margin:0; width:128px}
          figure svg {position:static; display:block; filter:drop-shadow(0 5px 4px #15427033)}
          figcaption {margin-top:7px; font:500 13px Inter; color:#161719}
        </style>
        <figure style="left:95px">${logo}<figcaption>FairEdit</figcaption></figure>
        <figure style="left:437px">
          <svg width="128" height="128" viewBox="0 0 128 128">
            <defs><linearGradient id="folder" x2="0" y2="1"><stop stop-color="#94d9ff"/><stop offset="1" stop-color="#43a7f4"/></linearGradient></defs>
            <path fill="#4ca8ea" d="M4 29Q4 19 14 19H47L60 29H114Q124 29 124 39V93H4Z"/>
            <rect x="9" y="36" width="109" height="46" rx="5" fill="#e8f2fc"/>
            <rect x="3" y="41" width="122" height="70" rx="9" fill="url(#folder)"/>
            <path fill="none" stroke="#2887c4" stroke-width="5" stroke-linecap="round" d="M52 92L68 61 M60 61L76 92 M48 83H80"/>
          </svg>
          <figcaption>Applications</figcaption>
        </figure>`,
      )
      await page.evaluate(() => document.fonts.ready)
      await page.screenshot({ path: 'tmp/review/dmg-layout.png' })
    }
    await page.close()
  }
  const page = await browser.newPage()
  for (const size of [32, 64, 256, 512, 1024]) {
    await page.setViewportSize({ width: size, height: size })
    await page.setContent('<style>body {margin:0} svg {width:100%; height:100%}</style>' + logo)
    await page.screenshot({ path: `src-tauri/icons/icon-${size}.png`, omitBackground: true })
  }
} finally {
  await browser.close()
}
