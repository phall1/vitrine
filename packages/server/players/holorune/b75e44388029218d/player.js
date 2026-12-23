// Plays one holorune.world/1 file. Any page can hold the player:
//   <script src="PLAYER/gpu.js"></script><script src="PLAYER/player.js" data-src="NAME.json"></script>
// Without data-src the file is the page's own ?src=NAME.json. Everything about the world itself,
// its clock and camera included, lives in player.wasm; this handles files, input and labels.
const script = document.currentScript
const STYLE = `
  :root { color-scheme: dark; font: 13px/1.2 "Noto Sans", system-ui, sans-serif; --ink: #f3f1eb; --ground: #181a1d; color: var(--ink); background: var(--ground) }
  body { margin: 0; height: 100vh; height: 100dvh; overflow: hidden }
  #stage, canvas { position: absolute; inset: 0; width: 100%; height: 100% }
  #stage { overflow: hidden; touch-action: none; cursor: grab }
  #stage:active { cursor: grabbing }
  #stage:focus-visible { outline: 2px solid #ff9955; outline-offset: -2px }
  .label { position: absolute; left: 0; top: 0; white-space: nowrap; pointer-events: none; user-select: none; -webkit-user-select: none;
    text-shadow: 0 0 3px var(--ground), 0 0 3px var(--ground), 0 0 2px var(--ground) }
  form { position: absolute; left: 16px; right: 16px; bottom: 12px; display: flex; gap: 12px; align-items: center }
  form[hidden] { display: none }
  button { font: inherit; color: inherit; background: color-mix(in srgb, var(--ink) 9%, var(--ground)); border: 1px solid color-mix(in srgb, var(--ink) 28%, var(--ground)); border-radius: 4px; padding: 4px 0; width: 56px }
  input { flex: 1; min-width: 0; accent-color: #ff9955 }
  output { font-variant-numeric: tabular-nums; min-width: 72px; text-align: right }
  #error { position: absolute; inset: 0; margin: auto; width: fit-content; height: fit-content; max-width: min(56ch, 90vw);
    font-size: 15px; line-height: 1.5; overflow-wrap: anywhere }
  #error[hidden] { display: none }
  #note { position: absolute; left: 16px; top: 12px; margin: 0; opacity: .7 }
  #note[hidden] { display: none }
`
const PAGE = `
<div id="stage" tabindex="0" role="img" aria-label="3D view. Drag to orbit, scroll to zoom, R to reset, Space to play or pause."></div>
<p id="note" hidden>Links and glow in this file aren't shown here.</p>
<form hidden>
  <button type="button">Play</button>
  <input type="range" step="any" aria-label="Time in seconds">
  <output></output>
</form>
<p id="error" role="alert" hidden></p>`
document.head.appendChild(document.createElement('style')).textContent = STYLE
document.body.insertAdjacentHTML('beforeend', PAGE)

const $ = (selector) => document.querySelector(selector)
const stage = $('#stage'), bar = $('form'), button = $('button'), slider = $('input'), clock = $('output')
const stats = { wasm_bytes: 0, parse_ms: 0, frame_cpu_ms: 0, frames: 0, backend: '' }
const recent = [], LINE = 16, LIFTS = 3

async function load(url) {
  const response = await fetch(url).catch(() => null), name = String(url).split('/').pop()
  if (!response) throw Error(`Could not load ${name}. A sandboxed page needs a host that sends Access-Control-Allow-Origin.`)
  if (!response.ok) throw Error(`Could not load ${name} (HTTP ${response.status}).`)
  return new Uint8Array(await response.arrayBuffer())
}

// Buffers in wasm memory, grown as needed. Views are made fresh: memory can move on any call.
function memory(e) {
  const slots = {}
  return {
    room(slot, bytes) {
      const old = slots[slot]
      if (old?.bytes >= bytes) return old.at
      if (old) e.holo_free(old.at, old.bytes)
      const at = e.holo_alloc(bytes, 16) >>> 0
      if (!at) throw Error('This world is too large for the memory available.')
      slots[slot] = { at, bytes }
      return at
    },
    put(slot, data) {
      const at = this.room(slot, Math.max(data.length, 1))
      new Uint8Array(e.memory.buffer, at, data.length).set(data)
      return at
    },
    drop(slot) { e.holo_free(slots[slot].at, slots[slot].bytes); delete slots[slot] },
    text(at, room) {
      const bytes = new Uint8Array(e.memory.buffer, at, room)
      return new TextDecoder().decode(bytes.subarray(0, bytes.indexOf(0)))
    },
  }
}

async function start() {
  const name = script.dataset.src ?? new URLSearchParams(location.search).get('src')
  if (!name) throw Error('Add ?src=NAME.json to the address to choose a world.')
  const [wasm, file] = await Promise.all([load(new URL('player.wasm', script.src)), load(name)])
  stats.wasm_bytes = wasm.length
  const { instance: { exports: e } } = await WebAssembly.instantiate(wasm, {})
  e.__wasm_call_ctors?.()
  const mem = memory(e), TEXT = 1024

  const began = performance.now()
  const src = mem.put('file', file), text = mem.room('text', TEXT)
  const world = e.holo_open(src, file.length, text, TEXT)
  mem.drop('file')
  stats.parse_ms = performance.now() - began
  if (!world) throw Error(mem.text(text, TEXT))

  const infoAt = mem.room('info', 40), frameAt = mem.room('frame', 24)
  e.holo_info(world, infoAt, 1)
  const info = new DataView(e.memory.buffer, infoAt, 40)
  const from = info.getFloat64(0, true), to = info.getFloat64(8, true), entities = info.getUint32(28, true)
  const background = [16, 20, 24].map((at) => info.getFloat32(at, true))
  dress(background)
  $('#note').hidden = !info.getUint32(32, true)
  const labels = Array.from({ length: entities }, (_, slot) => {
    e.holo_label(world, slot, text, TEXT)
    return mem.text(text, TEXT)
  })
  const gpu = await openGpu(() => {
    stage.querySelector('canvas')?.remove()
    return stage.insertBefore(document.createElement('canvas'), stage.firstChild)
  }, background)
  stats.backend = gpu.backend
  gpu.lost.then(() => fail(Error('The graphics device was lost. Reload to continue.')))

  // One element per label, made when it first comes into view. A label that would cover an
  // earlier one moves up a line, and stays out when it finds no room: only the page knows how
  // wide text is. Placed labels are kept by line, so a crowd of them stays cheap.
  const tags = new Map()
  let visible = new Set()
  function tagFor(slot) {
    let tag = tags.get(slot)
    if (!tag) {
      tag = document.createElement('span')
      tag.className = 'label'
      tag.textContent = labels[slot]
      tags.set(slot, tag)
    }
    return tag
  }
  function measure(shown) {
    const fresh = shown.filter(({ tag }) => !tag.span)
    for (const { tag } of fresh) stage.append(tag)
    for (const { tag } of fresh) tag.span = tag.offsetWidth
    for (const { tag } of fresh) if (!visible.has(tag)) tag.hidden = true
  }
  function place(count) {
    const placed = new DataView(e.memory.buffer, mem.room('labels', Math.max(count, 1) * 12), count * 12)
    const shown = Array.from({ length: count }, (_, i) => ({ tag: tagFor(placed.getUint32(i * 12, true)),
      x: placed.getFloat32(i * 12 + 4, true), y: placed.getFloat32(i * 12 + 8, true) }))
    measure(shown)
    const rows = new Map(), next = new Set()
    const taken = (x, y, span) => [-1, 0, 1].some((d) => rows.get(Math.floor(y / LINE) + d)
      ?.some((o) => Math.abs(o.y - y) < LINE && Math.abs(o.x - x) * 2 < o.span + span))
    for (const { tag, x, y: at } of shown) {
      let y = at, lifts = 0
      while (taken(x, y, tag.span) && lifts++ < LIFTS) y -= LINE
      if (lifts > LIFTS) continue
      const row = Math.floor(y / LINE)
      if (!rows.has(row)) rows.set(row, [])
      rows.get(row).push({ x, y, span: tag.span })
      tag.style.transform = `translate(${x}px, ${y}px) translate(-50%, -130%)`
      tag.hidden = false
      next.add(tag)
    }
    for (const tag of visible) if (!next.has(tag)) tag.hidden = true
    visible = next
  }

  function draw() {
    const width = stage.clientWidth, height = stage.clientHeight, ratio = devicePixelRatio
    if (!width || !height) return false
    const w = Math.round(width * ratio), h = Math.round(height * ratio)
    if (gpu.canvas.width !== w || gpu.canvas.height !== h) Object.assign(gpu.canvas, { width: w, height: h })
    const began = performance.now()
    e.holo_draw(world, width, height, frameAt, 1)
    const frame = new DataView(e.memory.buffer, frameAt, 24)
    const time = frame.getFloat64(0, true), playing = frame.getUint32(20, true)
    const [vertices, opaque, count] = [8, 12, 16].map((at) => frame.getUint32(at, true))
    const at = mem.room('vertices', Math.max(vertices, 1) * 32), labelsAt = mem.room('labels', Math.max(count, 1) * 12)
    e.holo_vertices(world, at, vertices)
    e.holo_labels(world, labelsAt, count)
    gpu.draw(new Uint8Array(e.memory.buffer, at, vertices * 32), opaque, vertices)
    place(count)
    recent[stats.frames++ % 120] = performance.now() - began
    slider.value = time
    clock.value = `${time.toFixed(2)} s`
    button.textContent = playing ? 'Pause' : 'Play'
    return playing
  }

  let queued = 0, last = 0
  function step(now) {
    queued = 0
    guard(() => {
      if (last) e.holo_advance(world, Math.min((now - last) / 1000, 0.1))
      last = draw() ? now : 0
      if (last) request()
    })
  }
  function request() { queued ||= requestAnimationFrame(step) }
  // Draws at once, for a caller that will look at the result.
  function now() { guard(draw); request() }
  const change = (act) => { act(); request() }

  slider.min = from
  slider.max = to
  bar.hidden = from === to
  slider.addEventListener('input', () => change(() => e.holo_seek(world, slider.valueAsNumber)))
  button.addEventListener('click', () => change(() => e.holo_toggle(world)))
  addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key === 'r' || event.key === 'R') change(() => e.holo_reset(world))
    else if (event.key === ' ' && event.target !== button) { event.preventDefault(); if (!event.repeat) change(() => e.holo_toggle(world)) }
  })
  stage.addEventListener('pointerdown', (event) => stage.setPointerCapture(event.pointerId))
  stage.addEventListener('pointermove', (event) => {
    if (stage.hasPointerCapture(event.pointerId)) change(() => e.holo_orbit(world, event.movementX, event.movementY))
  })
  stage.addEventListener('wheel', (event) => {
    event.preventDefault()
    change(() => e.holo_zoom(world, event.deltaY * (event.deltaMode ? 0.03 : 0.0015)))
  }, { passive: false })
  new ResizeObserver(request).observe(stage)
  now()
  return { seek(time) { e.holo_seek(world, time); now() } }
}

/** Colours the page after the world's background, given in linear light. */
function dress([r, g, b]) {
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.18, root = document.documentElement.style
  root.setProperty('--ground', `color(srgb-linear ${r} ${g} ${b})`)
  root.setProperty('--ink', light ? '#1b1c1e' : '#f3f1eb')
  root.colorScheme = light ? 'light' : 'dark'
}

function guard(run) { try { run() } catch (error) { fail(error) } }

function fail(error) {
  bar.hidden = true
  stage.hidden = true
  $('#error').textContent = error.message
  $('#error').hidden = false
}

let seek = () => {}
const ready = start().then((player) => { seek = player.seek }).catch((error) => { fail(error); throw error })
ready.catch(() => {})
window.__player = {
  ready,
  /** Pauses at `time` seconds and draws before returning. */
  seek: (time) => seek(time),
  stats() {
    const sorted = [...recent].sort((a, b) => a - b)
    return { ...stats, frame_cpu_ms: sorted[sorted.length >> 1] ?? 0 }
  },
}
