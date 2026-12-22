import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fork } from 'node:child_process'

const PORT = Number(process.env.PORT || 10000)
const PANEL_TOKEN = process.env.PANEL_TOKEN || ''
const MAIN_PATH = process.env.MAIN_PATH || './core/main.js'
const STORAGE_DIR = process.env.STORAGE || '/tmp/aethero-storage'

const MAX_LOGS = 250
const logs = []
let status = 'starting'
let child = null
let lastQrImage = null
let lastRawQr = null
let restartTimer = null
let stopping = false
let qrCooldownUntil = 0
let startingChild = false

function pushLog(line) {
  const time = new Date().toLocaleTimeString('es-EC', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
  logs.push(`[${time}] ${line}`)
  if (logs.length > MAX_LOGS) logs.shift()
}

function isAuthorized(req, url) {
  if (!PANEL_TOKEN) return true
  const queryToken = url.searchParams.get('token') || ''
  const authHeader = req.headers.authorization || ''
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
  const cookieHeader = req.headers.cookie || ''
  const cookieMatch = cookieHeader.match(/(?:^|;\s*)panel_token=([^;]+)/)
  const cookieToken = cookieMatch ? decodeURIComponent(cookieMatch[1]) : ''

  const candidate = queryToken || bearerToken || cookieToken
  if (!candidate) return false

  const a = Buffer.from(candidate)
  const b = Buffer.from(PANEL_TOKEN)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function resolveMainEntry() {
  const candidates = [
    MAIN_PATH,
    './core/main.js',
    './main.js',
    './src/core/main.js',
    './src/main.js',
    './index.js'
  ].filter(Boolean)

  for (const p of candidates) {
    const abs = path.resolve(p)
    if (fs.existsSync(abs)) return abs
  }
  return null
}

function ensureStorageDirs() {
  const base = path.resolve(STORAGE_DIR)
  fs.mkdirSync(path.join(base, 'creds'), { recursive: true })
  fs.mkdirSync(path.join(base, 'store'), { recursive: true })
  fs.mkdirSync(path.join(base, 'temp'), { recursive: true })
  return base
}

function startChild() {
  if (child || startingChild) return
  startingChild = true
  stopping = false
  clearTimeout(restartTimer)

  const entry = resolveMainEntry()
  if (!entry) {
    startingChild = false
    status = 'error'
    pushLog(`No encontré main.js (MAIN_PATH=${MAIN_PATH})`)
    return
  }

  let storageAbs
  try {
    storageAbs = ensureStorageDirs()
  } catch (err) {
    startingChild = false
    status = 'error'
    pushLog(`[ERR] No pude crear STORAGE (${STORAGE_DIR}): ${err.message}`)
    return
  }

  status = 'running'
  pushLog(`Iniciando Aethero (${entry}) con STORAGE=${storageAbs}...`)

  const childEnv = {
    ...process.env,
    STORAGE: storageAbs
  }

  const currentChild = fork(entry, [], {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc']
  })
  child = currentChild
  startingChild = false

  currentChild.stdout?.on('data', (chunk) => {
    const text = chunk.toString().trim()
    if (!text) return
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) pushLog(line.trim())
    }
  })

  currentChild.stderr?.on('data', (chunk) => {
    const text = chunk.toString().trim()
    if (!text) return
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) pushLog(`[ERR] ${line.trim()}`)
    }
  })

  currentChild.on('message', (msg) => {
    if (currentChild !== child) return

    if (msg?.type === 'pairing' && msg?.event === 'qr-code') {
      lastQrImage = msg?.data?.qrCodeImage || null
      lastRawQr = msg?.data?.rawQrCode || null
      status = 'qr_ready'
      const now = Date.now()
      if (now >= qrCooldownUntil) {
        qrCooldownUntil = now + 4000
        pushLog('[IPC] QR actualizado listo en /qr')
      }
      return
    }

    if (msg?.type === 'restart') {
      const code = msg?.reasonCode
      if (code === 408 || code === 428 || code === 440) {
        const now = Date.now()
        if (now < qrCooldownUntil) return
        qrCooldownUntil = now + 5000
      }
      pushLog(`[IPC] ${JSON.stringify(msg)}`)
      return
    }

    if (msg?.type === 'connected' || msg?.event === 'open') {
      status = 'connected'
      lastQrImage = null
      lastRawQr = null
      pushLog('[IPC] WhatsApp conectado')
      return
    }

    pushLog(`[IPC] ${JSON.stringify(msg)}`)
  })

  currentChild.on('exit', (code, signal) => {
    if (child === currentChild) child = null
    pushLog(`Proceso cerrado (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)

    if (stopping) {
      status = 'stopped'
      return
    }

    status = 'restarting'
    clearTimeout(restartTimer)
    restartTimer = setTimeout(() => {
      if (!stopping && !child) startChild()
    }, 5000)
  })
}

function stopChild() {
  stopping = true
  clearTimeout(restartTimer)
  if (!child) {
    status = 'stopped'
    return
  }
  pushLog('Deteniendo proceso hijo...')
  const target = child
  child = null
  target.kill('SIGKILL')
}

function renderPanelHtml() {
  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Aethero Panel</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f1115; color: #e6edf3; margin: 0; padding: 16px; }
    .top { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; margin-bottom: 14px; }
    .btns { display: flex; gap: 8px; }
    button { background: #1f6feb; color: #fff; border: 0; padding: 8px 14px; border-radius: 6px; cursor: pointer; }
    button.stop { background: #da3633; }
    .grid { display: grid; grid-template-columns: 280px 1fr; gap: 16px; }
    @media (max-width: 800px) { .grid { grid-template-columns: 1fr; } }
    .card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 12px; }
    #qrBox img { width: 240px; height: 240px; background: #fff; padding: 8px; border-radius: 6px; display: block; }
    pre { background: #0a0d12; padding: 12px; border-radius: 6px; height: 65vh; overflow: auto; font-size: 12px; line-height: 1.4; margin: 0; }
    .muted { color: #8b949e; font-size: 13px; }
  </style>
</head>
<body>
  <div class="top">
    <div>
      <strong>Aethero</strong> — Estado: <span id="status">...</span>
    </div>
    <div class="btns">
      <button onclick="action('start')">Start</button>
      <button onclick="action('restart')">Restart</button>
      <button class="stop" onclick="action('stop')">Stop</button>
    </div>
  </div>
  <div class="grid">
    <div class="card" id="qrBox">
      <div class="muted" style="margin-bottom:8px">QR de vinculación</div>
      <img id="qrImg" alt="QR" style="display:none" />
      <div id="qrEmpty" class="muted">Esperando QR...</div>
      <div style="margin-top:8px"><a id="qrLink" href="/qr" target="_blank" style="color:#58a6ff">Abrir /qr</a></div>
    </div>
    <div class="card">
      <pre id="logs"></pre>
    </div>
  </div>
  <script>
    const params = new URLSearchParams(location.search)
    const token = params.get('token') || ''
    const q = token ? '?token=' + encodeURIComponent(token) : ''
    document.getElementById('qrLink').href = '/qr' + q

    async function action(name) {
      await fetch('/api/' + name + q, { method: 'POST' })
      poll()
    }

    async function poll() {
      const res = await fetch('/api/state' + q)
      if (!res.ok) return
      const data = await res.json()
      document.getElementById('status').textContent = data.status
      document.getElementById('logs').textContent = data.logs.join('\\n')
      const img = document.getElementById('qrImg')
      const empty = document.getElementById('qrEmpty')
      if (data.qrCodeImage) {
        img.src = data.qrCodeImage
        img.style.display = 'block'
        empty.style.display = 'none'
      } else {
        img.style.display = 'none'
        empty.style.display = 'block'
      }
    }

    poll()
    setInterval(poll, 2000)
  </script>
</body>
</html>`
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)

  if (!isAuthorized(req, url)) {
    res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({ error: 'Unauthorized' }))
  }

  if (PANEL_TOKEN && url.searchParams.get('token') === PANEL_TOKEN) {
    res.setHeader('Set-Cookie', `panel_token=${encodeURIComponent(PANEL_TOKEN)}; HttpOnly; SameSite=Lax; Path=/`)
  }

  if (url.pathname === '/' || url.pathname === '/panel.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end(renderPanelHtml())
  }

  if (url.pathname === '/qr') {
    if (!lastQrImage) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end('Aún no hay QR disponible')
    }
    const base64 = lastQrImage.replace(/^data:image\/\w+;base64,/, '')
    const img = Buffer.from(base64, 'base64')
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' })
    return res.end(img)
  }

  if (url.pathname === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({
      status,
      logs,
      qrCodeImage: lastQrImage,
      hasRawQr: Boolean(lastRawQr)
    }))
  }

  if (req.method === 'POST' && url.pathname === '/api/start') {
    startChild()
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({ ok: true, status }))
  }

  if (req.method === 'POST' && url.pathname === '/api/stop') {
    stopChild()
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({ ok: true, status }))
  }

  if (req.method === 'POST' && url.pathname === '/api/restart') {
    stopping = false
    clearTimeout(restartTimer)
    if (child) {
      const target = child
      child = null
      target.once('exit', () => startChild())
      target.kill('SIGKILL')
    } else {
      startChild()
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({ ok: true, status }))
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ error: 'Not found' }))
})

server.listen(PORT, '0.0.0.0', () => {
  pushLog(`Panel activo en puerto ${PORT}`)
  startChild()
})
