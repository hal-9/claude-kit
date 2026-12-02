#!/usr/bin/env node
// Builds the story-loop explainer video with what a Mac already has:
// `say` for the voice, the board's own demo for footage, Playwright to render
// explainer.html frame by frame, ffmpeg to encode.
//   node build.mjs [voice] [shots] [render] [mix]   (no argument: all of them)
//   Background music: put a track at video/music.mp3 (git-ignored), or MUSIC=<file>.
//   MUSIC_DB=-24 node build.mjs mix                  (quieter music, no re-render)
//   MUSIC_START=22 starts the track 22 seconds in (both can live in video/.env).
//   MUSIC_LOOP_START / MUSIC_LOOP_END / MUSIC_XFADE set the loop seam (see mix()).
//   VOICE="Ava (Premium)" node build.mjs voice    (any voice from: say -v '?')
// Playwright is taken from the directory you run this in (a repo that has it
// in node_modules), or from PLAYWRIGHT_FROM.
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, 'out')
const SHOTS = join(HERE, 'shots')
const VOICE = process.env.VOICE || 'Samantha'
const RATE = process.env.RATE || '172'
const FPS = 30
const SIZE = { width: 1280, height: 720 }
const PAUSE = 0.55 // silence after each scene

const steps = process.argv.slice(2)
const wants = step => !steps.length || steps.includes(step)
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const sleep = ms => new Promise(done => setTimeout(done, ms))
const playwright = () => createRequire(join(process.env.PLAYWRIGHT_FROM || process.cwd(), 'x.js'))('playwright')
// Use the newest headless Chromium Playwright has already downloaded, so a
// version mismatch with this repo's Playwright does not mean another download.
function launch() {
  const cache = join(homedir(), 'Library/Caches/ms-playwright')
  const shells = existsSync(cache) ? readdirSync(cache).filter(d => d.startsWith('chromium_headless_shell-')).sort() : []
  const found = shells.map(d => join(cache, d, 'chrome-headless-shell-mac-arm64/chrome-headless-shell')).filter(existsSync).at(-1)
  const executablePath = process.env.CHROME_PATH || found
  return playwright().chromium.launch(executablePath ? { executablePath } : {})
}

mkdirSync(OUT, { recursive: true })
mkdirSync(SHOTS, { recursive: true })

// ---- voice: one clip per scene, then scenes.js with the timings the page animates to

// With ELEVENLABS_API_KEY in video/.env (git-ignored) the narration comes from
// ElevenLabs; without it, from the Mac's own `say`. The key is only ever sent
// to api.elevenlabs.io and is never printed.
try { process.loadEnvFile(join(HERE, '.env')) } catch { /* no .env: local voice */ }
const ELEVEN_KEY = process.env.ELEVENLABS_API_KEY
const ELEVEN_VOICE = process.env.ELEVENLABS_VOICE_ID || 'JBFqnCBsd6RMkjVDRZzb' // "George", a default voice
const ELEVEN_MODEL = process.env.ELEVENLABS_MODEL || 'eleven_multilingual_v2'

async function speak(text, base) {
  if (!ELEVEN_KEY) {
    sh('say', ['-v', VOICE, '-r', RATE, '-o', `${base}.aiff`, text])
    return `${base}.aiff`
  }
  const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${ELEVEN_VOICE}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'xi-api-key': ELEVEN_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ text, model_id: ELEVEN_MODEL }),
  })
  if (!response.ok) throw new Error(`ElevenLabs answered ${response.status}: ${(await response.text()).slice(0, 300)}`)
  writeFileSync(`${base}.mp3`, Buffer.from(await response.arrayBuffer()))
  return `${base}.mp3`
}

async function voice() {
  const script = JSON.parse(readFileSync(join(HERE, 'script.json'), 'utf8'))
  let start = 0
  const list = []
  const scenes = []
  for (const scene of script) {
    const wav = join(OUT, `${scene.id}.wav`)
    const raw = await speak(scene.text, join(OUT, scene.id))
    const spoken = Number(sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', raw]))
    const duration = Math.round((spoken + PAUSE) * 100) / 100
    sh('ffmpeg', ['-y', '-v', 'error', '-i', raw, '-af', 'apad', '-t', String(duration), '-ar', '44100', '-ac', '2', wav])
    list.push(`file '${wav}'`)
    // Captions: one per sentence, timed by its share of the scene's characters.
    const sentences = scene.text.match(/[^.?!:]+[.?!:]+/g).map(s => s.trim())
    const total = sentences.reduce((n, s) => n + s.length, 0)
    let at = start
    const captions = sentences.map(text => {
      const end = at + spoken * (text.length / total)
      const caption = { text, start: Math.round(at * 100) / 100, end: Math.round(end * 100) / 100 }
      at = end
      return caption
    })
    scenes.push({ id: scene.id, start: Math.round(start * 100) / 100, duration, captions })
    start += duration
  }
  writeFileSync(join(OUT, 'audio.txt'), list.join('\n') + '\n')
  sh('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', join(OUT, 'audio.txt'), '-c', 'copy', join(OUT, 'voice.wav')])
  writeFileSync(join(HERE, 'scenes.js'), `window.SCENES = ${JSON.stringify(scenes, null, 2)}\n`)
  console.log(`voice: ${scenes.length} scenes, ${start.toFixed(1)}s, ${ELEVEN_KEY ? `ElevenLabs voice ${ELEVEN_VOICE}` : `local voice "${VOICE}"`}`)
}

// ---- shots: real screenshots of the board, taken from its demo replay. Where
// the page should look in each one is measured from the board's own elements
// and written to regions.js, so a board redesign needs no hand-measured pixels.

async function shots() {
  const port = 4391
  const VIEW = { width: 1440, height: 900 }
  const server = spawn('node', [join(HERE, '../skills/story-loop/board/server.mjs'), '--demo', '--port', String(port), '--no-open'], { stdio: 'ignore' })
  let browser
  // Everything after the spawn sits inside try: a failed launch must not leave the server running.
  try {
    browser = await launch()
    const page = await browser.newPage({ viewport: VIEW, deviceScaleFactor: 2, colorScheme: 'dark' })
    await sleep(800)
    await page.goto(`http://127.0.0.1:${port}`)
    if (!(await page.getByText('Second review').count())) throw new Error(`port ${port} is serving another board; stop whatever listens there`)
    const shot = (name, full = false) => page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: full })
    // A box in fractions [x0, y0, x1, y1] of a page W x H, padded by `pad` pixels and clipped to it.
    const frac = ({ x, y, width, height }, pad = 0, W = VIEW.width, H = VIEW.height) =>
      [(x - pad) / W, (y - pad) / H, (x + width + pad) / W, (y + height + pad) / H].map(v => Math.round(clamp01(v) * 1000) / 1000)
    const clamp01 = v => Math.min(1, Math.max(0, v))
    const union = boxes => {
      const x0 = Math.min(...boxes.map(b => b.x)), y0 = Math.min(...boxes.map(b => b.y))
      return { x: x0, y: y0, width: Math.max(...boxes.map(b => b.x + b.width)) - x0, height: Math.max(...boxes.map(b => b.y + b.height)) - y0 }
    }
    const boxOf = locator => locator.boundingBox().then(b => { if (!b) throw new Error(`not on the board: ${locator}`); return b })
    // A box in page coordinates (for a full-page shot), not viewport ones.
    const pageBox = sel => page.evaluate(q => { const r = document.querySelector(q).getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height } }, sel)
    const regions = {}

    // While the workers build: the stage graph and who is working on what.
    await sleep(9_000); await shot('board-build')
    regions.stages = frac(union(await Promise.all((await page.getByRole('button', { name: /show what this stage ended with/ }).all()).map(boxOf))), 36)
    regions.working = frac(await boxOf(page.locator('#sec-working')), 24)

    // The ended run, whole page: "Over to review", the cards, the learning loop.
    await sleep(64_000)
    await page.getByText('Over to review.').waitFor({ timeout: 30_000 })
    await sleep(1500)
    await shot('board-end', true)
    const H = await page.evaluate(() => document.documentElement.scrollHeight)
    regions.endAspect = Math.round(H / VIEW.width * 1000) / 1000
    const endFrac = async (sel, pad) => frac(await pageBox(sel), pad, VIEW.width, H)
    const handoff = await page.getByRole('heading', { name: 'Over to your colleague' }).evaluate(h => { const r = h.parentElement.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height } })
    regions.handoff = frac(handoff, 24, VIEW.width, H)
    regions.cards = frac(union([await pageBox('#card-findings'), await pageBox('#card-checks')]), 24, VIEW.width, H)
    regions.learned = await endFrac('#card-learned', 24)
    regions.change = await endFrac('#card-change', 24)

    // The sign-off page: goals, the planned map, the hard decisions.
    await page.getByRole('button', { name: 'The signed plan' }).click()
    await page.locator('#so-main .so-top').first().waitFor({ timeout: 20_000 })
    await sleep(1200)
    await shot('board-signoff')
    regions.goals = frac(union([await boxOf(page.locator('#so .so-top')), await boxOf(page.locator('#so .so-sec').first())]), 24)
    // the planned map, down to where the footer bar covers it
    const plan = await boxOf(page.locator('#so .so-sec').nth(1)), bar = await boxOf(page.locator('#so-bar'))
    regions.plan = frac({ ...plan, height: Math.min(plan.y + plan.height, bar.y - 24) - plan.y }, 24)
    await page.keyboard.press('Escape')
    await sleep(500)

    // The walkthrough opens with the map of how the change was built.
    await page.getByRole('button', { name: 'Walk through this change' }).click()
    await sleep(1500)
    await page.locator('#wt-map').evaluate(el => el.scrollIntoView({ block: 'start' }))
    await sleep(700)
    await shot('board-map')
    regions.map = frac(await boxOf(page.locator('#wt-map')), 16)

    // Then a change with proven and risky notes.
    const target = page.locator('#wt .wt-x', { hasText: 'reading_lists_controller.rb' }).first()
    await target.evaluate(el => el.scrollIntoView({ block: 'start' }))
    await sleep(700)
    await shot('board-walk')
    regions.walk = frac(await boxOf(target), 16)
    regions.chips = await target.evaluate(el => [...el.querySelectorAll('.seg-notes .chip')].slice(0, 3).map(c => { const r = c.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } }))
    regions.chips = regions.chips.map(b => frac(b, 3))


    writeFileSync(join(HERE, 'regions.js'), `window.REGIONS = ${JSON.stringify(regions, null, 2)}\n`)
    console.log(`shots: 5 screenshots in ${SHOTS}, regions in regions.js`)
  } finally {
    await browser?.close()
    server.kill()
  }
}

// ---- render: explainer.html is a pure function of time (window.seek), so every
// frame is a screenshot at an exact timestamp; no screen recording, no dropped frames.

async function render() {
  const browser = await launch()
  const page = await browser.newPage({ viewport: SIZE, deviceScaleFactor: 1.5 })
  await page.goto(pathToFileURL(join(HERE, 'explainer.html')).href)
  await page.evaluate(() => document.fonts.ready)
  const total = await page.evaluate(() => window.TOTAL)
  const frames = Math.ceil(total * FPS)
  const silent = join(OUT, 'silent.mp4')
  const ffmpeg = spawn('ffmpeg', ['-y', '-v', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '26', '-preset', 'slow', '-vf', 'scale=1920:1080:flags=lanczos', silent], { stdio: ['pipe', 'inherit', 'inherit'] })
  for (let i = 0; i < frames; i++) {
    await page.evaluate(t => window.seek(t), i / FPS)
    const frame = await page.screenshot({ type: 'jpeg', quality: 93 })
    if (!ffmpeg.stdin.write(frame)) await new Promise(done => ffmpeg.stdin.once('drain', done))
    if (i % 300 === 0) console.log(`render: ${Math.round((i / frames) * 100)}%`)
  }
  ffmpeg.stdin.end()
  await new Promise((done, fail) => ffmpeg.on('close', code => code ? fail(new Error(`ffmpeg exited ${code}`)) : done()))
  await browser.close()
  console.log(`render: ${frames} frames (${total.toFixed(1)}s)`)
}

// ---- mix: picture + voice, plus video/music.mp3 quietly underneath when it exists.
// Separate from render, so the sound can be redone without redrawing a frame.

function mix() {
  const silent = join(OUT, 'silent.mp4')
  const final = join(OUT, 'story-loop.mp4')
  const music = process.env.MUSIC || join(HERE, 'music.mp3')
  const length = Number(sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', silent]))
  const encode = ['-c:v', 'copy', '-c:a', 'aac', '-b:a', '80k', '-t', String(length), '-movflags', '+faststart', final]
  if (!existsSync(music)) {
    sh('ffmpeg', ['-y', '-v', 'error', '-i', silent, '-i', join(OUT, 'voice.wav'), '-map', '0:v', '-map', '1:a', ...encode])
    return console.log(`mix: ${final}, voice only`)
  }
  // The music sits well under the voice, dips further while someone speaks, and
  // fades in and out. If it is shorter than the film it loops: the first pass runs
  // from MUSIC_START to MUSIC_LOOP_END, every later pass from MUSIC_LOOP_START, and
  // each pass overlaps the next by MUSIC_XFADE seconds with an equal-power crossfade.
  // For a seam on the beat, MUSIC_LOOP_END - MUSIC_XFADE and MUSIC_LOOP_START must be
  // the same point in the bar (pick them where the rhythm of the two spots matches).
  const level = process.env.MUSIC_DB || '-21'
  const num = (key, fallback) => Number(process.env[key] ?? fallback)
  const first = num('MUSIC_START', 0), xfade = num('MUSIC_XFADE', 4)
  const end = num('MUSIC_LOOP_END', sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', music]))
  const from = num('MUSIC_LOOP_START', first)
  const passes = 1 + Math.max(0, Math.ceil((length + 1 - (end - first)) / (end - from - xfade)))
  const cut = (i, a) => `[s${i}]atrim=start=${a}:end=${end},asetpts=PTS-STARTPTS[p${i}]`
  const loop = [
    `[2:a]asplit=${passes}${Array.from({ length: passes }, (_, i) => `[s${i}]`).join('')}`,
    ...Array.from({ length: passes }, (_, i) => cut(i, i ? from : first)),
    ...Array.from({ length: passes - 1 }, (_, i) => `[${i ? `x${i}` : 'p0'}][p${i + 1}]acrossfade=d=${xfade}:c1=qsin:c2=qsin[x${i + 1}]`),
  ]
  const graph = [
    ...loop,
    `[${passes > 1 ? `x${passes - 1}` : 'p0'}]atrim=0:${length},volume=${level}dB,afade=t=in:d=2,afade=t=out:st=${(length - 3).toFixed(2)}:d=3[bed]`,
    `[1:a]apad,atrim=0:${length},asplit[voice][key]`,
    `[bed][key]sidechaincompress=threshold=0.03:ratio=4:attack=40:release=600[ducked]`,
    `[voice][ducked]amix=inputs=2:normalize=0[a]`,
  ].join(';')
  sh('ffmpeg', ['-y', '-v', 'error', '-i', silent, '-i', join(OUT, 'voice.wav'), '-i', music, '-filter_complex', graph, '-map', '0:v', '-map', '[a]', ...encode])
  console.log(`mix: ${final}, voice over music at ${level} dB, ${passes} pass${passes > 1 ? 'es' : ''} of the music`)
}

if (wants('voice')) await voice()
if (wants('shots')) await shots()
if (wants('render')) await render()
if (wants('mix') || wants('render')) mix()
