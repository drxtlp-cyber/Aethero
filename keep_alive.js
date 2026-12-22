import http from 'http'
import fs from 'fs'
import path from 'path'
import { fork } from 'child_process'

const PORT = process.env.PORT || 3000
const PANEL_TOKEN = process.env.PANEL_TOKEN || ''
const MAIN_PATH = process.env.MAIN_PATH || './main.js'
const STORAGE_DIR = process.env.STORAGE || './storage'

let child = null
let status = 'starting'
const logs = []
const MAX_LOGS = 300

function pushLog(line) {
  const clean = String(line).replace(/\u001b\[[0-9;]*m/g, '')
  for (const l of clean.split('\n')) {
    if (!l.trim()) continue
    logs.push(`[${new Date().toLocaleTimeString('es-EC')}] ${l}`)
    if (logs.length > MAX_LOGS) logs.shift()
  }
}

function startBot() {
  if (child) return
  status = 'running'
  pushLog('Iniciando proceso hijo de Aethero...')

  child = fork(MAIN_PATH, {
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    env: process.env
  })

  child.stdout?.on('data', (d) => pushLog(d.toString()))
  child.stderr?.on('data', (d) => pushLog(d.toString()))

  child.on('message', (msg) => {
    pushLog(`[IPC] ${JSON.stringify(msg)}`)
    if (msg?.type === 'open') status = 'connected'
    if (msg?.type === 'close' || msg?.type === 'restart') status = 'reconnecting'
  })

  child.on('exit', (code) => {
    child = null
    status = 'stopped'
    pushLog(`Proceso cerrado con código ${code}`)
  })
}

function restartBot() {
  if (!child) return startBot()
  pushLog('Reiniciando Aethero desde el panel...')
  child.once('exit', () => startBot())
  child.kill('SIGTERM')
}

function sendInput(text) {
  if (!child?.stdin?.writable) return false
  child.stdin.write(text.endsWith('\n') ? text : text + '\n')
  pushLog(`[INPUT] ${text}`)
  return true
}

function authorized(req) {
  if (!PANEL_TOKEN) return true
  const url = new URL(req.url, 'http://localhost')
  const qToken = url.searchParams.get('token')
  const hToken = req.headers['x-panel-token']
  return qToken === PANEL_TOKEN || hToken === PANEL_TOKEN
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    return res.end('ok')
  }

  if (!authorized(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ error: 'Unauthorized' }))
  }

if (url.pathname === '/') {
    const htmlPath = path.resolve('./panel.html')
    if (!fs.existsSync(htmlPath)) {
      res.writeHead(404)
      return res.end('Falta panel.html')
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end(fs.readFileSync(htmlPath))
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
    const credsDir = path.join(STORAGE_DIR, 'creds')
    const hasCreds = fs.existsSync(credsDir) && fs.readdirSync(credsDir).length > 0
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ status, hasCreds, logs }))
  }

  if (req.method === 'POST' && url.pathname === '/api/action') {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      try {
        const { action, input } = JSON.parse(body || '{}')
        if (action === 'restart') restartBot()
        if (action === 'start') startBot()
        if (action === 'stop' && child) child.kill('SIGTERM')
        if (action === 'input') sendInput(input || '')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: e.message }))
      }
    })
    return
  }

  res.writeHead(404)
  res.end('Not found')
})

server.listen(PORT, () => {
  pushLog(`Panel activo en puerto ${PORT}`)
  startBot()
})
