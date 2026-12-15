#!/usr/bin/env node
// am-proxy: a proxy for Account Manager, reachable from anywhere through a Cloudflare quick tunnel.
//
// Cloudflare's free quick tunnels (https://<random>.trycloudflare.com) pass web requests and WebSockets, not proxy
// traffic, so each proxied connection travels inside its own WebSocket:
//
//   Account Manager ──wss://…trycloudflare.com/tunnel──▶ cloudflared ──▶ am-proxy ──TCP──▶ the site
//
// The client asks for GET /tunnel with Upgrade: websocket, Authorization: Basic user:password and
// X-Tunnel-Target: host:port. am-proxy connects to the target and answers 101, after which the connection's bytes
// travel as binary frames. Sites therefore see this server's IP address.
//
// Needs Node 18 or later and cloudflared; nothing else. Runs on Linux, macOS and Windows. Run "am-proxy help" for
// the commands.

import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { format } from 'node:util'

const VERSION = '1.1.0'
const WINDOWS = process.platform === 'win32'
const HOME = process.env.AM_PROXY_HOME || (WINDOWS ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'am-proxy') : path.join(os.homedir(), '.am-proxy'))
const CONFIG = path.join(HOME, 'config.json')
const STATE = path.join(HOME, 'state.json')
const LOG = path.join(HOME, 'am-proxy.log')
const SELF = fileURLToPath(import.meta.url)
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME = 16 * 1024 * 1024
const PING_MS = 30_000
const MAX_CONNECTIONS = 1024

// ── Files ─────────────────────────────────────────────────────────────────────────────────────────────────────────

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function writeJson(file, value) {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  const text = JSON.stringify(value, null, 2) + '\n'
  fs.writeFileSync(temp, text, { mode: 0o600 })
  try {
    fs.renameSync(temp, file)
  } catch {
    // Windows refuses to replace a file another process has open for a moment; write it in place instead.
    fs.rmSync(temp, { force: true })
    fs.writeFileSync(file, text, { mode: 0o600 })
  }
}

const newPassword = () => randomBytes(18).toString('base64url')

/** The settings, created with a random user and password the first time. */
function config() {
  let value = readJson(CONFIG)
  if (!value?.username || !value?.password) {
    value = { username: `am-${randomBytes(3).toString('hex')}`, password: newPassword(), allowPrivate: false, ...value }
    if (!value.password) value.password = newPassword()
    writeJson(CONFIG, value)
  }
  return value
}

const alive = pid => {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

/** The running server's state, or null when none runs. */
function running() {
  const state = readJson(STATE)
  return state && alive(state.pid) ? state : null
}

function log(...parts) {
  console.log(new Date().toISOString(), ...parts)
}

// ── WebSocket ─────────────────────────────────────────────────────────────────────────────────────────────────────

function frame(opcode, payload) {
  const length = payload.length
  const header = Buffer.alloc(length < 126 ? 2 : length < 65536 ? 4 : 10)
  header[0] = 0x80 | opcode
  if (length < 126) header[1] = length
  else if (length < 65536) {
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

/** The bytes of a WebSocket's binary frames, as a stream. The server's own frames are not masked. */
class WebSocketStream extends Duplex {
  #socket
  #buffer = Buffer.alloc(0)
  #ended = false
  #ping

  constructor(socket, head) {
    super()
    this.#socket = socket
    socket.on('data', chunk => this.#receive(chunk))
    socket.on('end', () => this.push(null))
    socket.on('close', () => this.destroy())
    socket.on('error', error => this.destroy(error))
    this.#ping = setInterval(() => this.#send(0x9, Buffer.alloc(0)), PING_MS)
    this.#ping.unref()
    if (head?.length) this.#receive(head)
  }

  #send(opcode, payload, done) {
    if (this.#socket.destroyed) return done?.(new Error('The WebSocket is closed'))
    this.#socket.write(frame(opcode, payload), done)
  }

  #receive(chunk) {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk
    while (this.#buffer.length >= 2) {
      const buffer = this.#buffer
      const opcode = buffer[0] & 0x0f
      const masked = (buffer[1] & 0x80) !== 0
      let length = buffer[1] & 0x7f
      let offset = 2
      if (length === 126) {
        if (buffer.length < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buffer.length < 10) return
        length = Number(buffer.readBigUInt64BE(2))
        offset = 10
      }
      if (length > MAX_FRAME) return this.destroy(new Error('WebSocket frame too large'))
      const maskAt = offset
      if (masked) offset += 4
      if (buffer.length < offset + length) return
      const payload = Buffer.from(buffer.subarray(offset, offset + length))
      if (masked) for (let index = 0; index < payload.length; index++) payload[index] ^= buffer[maskAt + (index & 3)]
      this.#buffer = buffer.subarray(offset + length)
      if (opcode <= 0x2) {
        if (payload.length && !this.push(payload)) this.#socket.pause()
      } else if (opcode === 0x8) {
        if (!this.#ended) {
          this.#ended = true
          this.#send(0x8, Buffer.alloc(0))
        }
        this.push(null)
        this.#socket.end()
        return
      } else if (opcode === 0x9) this.#send(0xa, payload)
    }
  }

  _read() {
    this.#socket.resume()
  }

  _write(chunk, _encoding, done) {
    this.#send(0x2, chunk, done)
  }

  _final(done) {
    if (!this.#ended) {
      this.#ended = true
      this.#send(0x8, Buffer.alloc(0))
    }
    this.#socket.end()
    done()
  }

  _destroy(error, done) {
    clearInterval(this.#ping)
    this.#socket.destroy()
    done(error)
  }
}

// ── Proxy server ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Addresses a public proxy must not reach unless allowPrivate is set: this machine and its private networks. */
const PRIVATE = new net.BlockList()
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]]) PRIVATE.addSubnet(address, prefix, 'ipv4')
for (const [address, prefix] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) PRIVATE.addSubnet(address, prefix, 'ipv6')

function isPrivate(address, family) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return PRIVATE.check(mapped[1], 'ipv4')
  return PRIVATE.check(address, family === 6 ? 'ipv6' : 'ipv4')
}

function parseTarget(value) {
  const match = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9.-]+)):(\d{1,5})$/i.exec(String(value ?? '').trim())
  const port = Number(match?.[3])
  if (!match || port < 1 || port > 65535) return null
  return { host: match[1] ?? match[2], port }
}

/** The address to connect to, looked up once so a name cannot point elsewhere between the check and the connect. */
async function resolveTarget(host, allowPrivate) {
  const found = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await dns.lookup(host, { all: true })
  const allowed = found.filter(item => allowPrivate || !isPrivate(item.address, item.family))
  if (!allowed.length) throw Object.assign(new Error('private address'), { status: 403 })
  return allowed.find(item => item.family === 4) ?? allowed[0]
}

function sameSecret(given, expected) {
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

function authorized(header, settings) {
  const match = /^Basic\s+(.+)$/i.exec(header ?? '')
  if (!match) return false
  const text = Buffer.from(match[1], 'base64').toString()
  const at = text.indexOf(':')
  if (at < 0) return false
  // Both are compared in full, so the time taken says nothing about which part was wrong.
  const user = sameSecret(text.slice(0, at), settings.username)
  const password = sameSecret(text.slice(at + 1), settings.password)
  return user && password
}

function refuse(socket, status, reason, extra = '') {
  if (socket.destroyed) return
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`)
}

/** The settings, read again when the file changes, so "credentials --reset" applies without a restart. */
let settings = null
let settingsTime = 0
function currentSettings() {
  try {
    const time = fs.statSync(CONFIG).mtimeMs
    if (!settings || time !== settingsTime) {
      settings = config()
      settingsTime = time
    }
  } catch {
    settings = config()
  }
  return settings
}

function createProxy() {
  let open = 0
  const server = http.createServer((request, response) => {
    // A plain visit to the public link shows that the server is up, and nothing else.
    if (request.method === 'GET' && (request.url === '/' || request.url === '/health')) {
      response.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end(`am-proxy ${VERSION}\n`)
    } else response.writeHead(404).end()
  })

  server.on('upgrade', async (request, socket, head) => {
    socket.on('error', () => {})
    if (request.url !== '/tunnel' || String(request.headers.upgrade).toLowerCase() !== 'websocket' || !request.headers['sec-websocket-key']) return refuse(socket, 404, 'Not Found')
    const settings = currentSettings()
    if (!authorized(request.headers.authorization, settings)) {
      // A pause slows down anyone guessing passwords.
      setTimeout(() => refuse(socket, 401, 'Unauthorized', 'WWW-Authenticate: Basic realm="am-proxy"\r\n'), 1000)
      return
    }
    const target = parseTarget(request.headers['x-tunnel-target'])
    if (!target) return refuse(socket, 400, 'Bad Request')
    if (open >= MAX_CONNECTIONS) return refuse(socket, 503, 'Service Unavailable')

    let address
    try {
      address = await resolveTarget(target.host, settings.allowPrivate)
    } catch (error) {
      return refuse(socket, error.status ?? 502, error.status === 403 ? 'Forbidden' : 'Bad Gateway')
    }
    const upstream = net.connect({ host: address.address, port: target.port, family: address.family })
    upstream.setTimeout(15_000, () => upstream.destroy(new Error('timeout')))
    upstream.once('error', () => refuse(socket, 502, 'Bad Gateway'))
    upstream.once('connect', () => {
      upstream.setTimeout(0)
      upstream.setNoDelay(true)
      upstream.removeAllListeners('error')
      if (socket.destroyed) return upstream.destroy()
      const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + GUID).digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      socket.setNoDelay(true)
      const stream = new WebSocketStream(socket, head)
      open++
      let counted = true
      const done = () => {
        if (counted) open--
        counted = false
        stream.destroy()
        upstream.destroy()
      }
      stream.on('error', done).on('close', done)
      upstream.on('error', done).on('close', done)
      stream.pipe(upstream)
      upstream.pipe(stream)
    })
  })
  return server
}

// ── Cloudflare tunnel ─────────────────────────────────────────────────────────────────────────────────────────────

function cloudflaredPath() {
  const settings = currentSettings()
  const candidates = [process.env.AM_PROXY_CLOUDFLARED, settings.cloudflared, path.join(HOME, 'bin', WINDOWS ? 'cloudflared.exe' : 'cloudflared')].filter(Boolean)
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate
  return 'cloudflared'
}

/** Keep a quick tunnel to the local port open, starting it again when it ends or its link stops answering. */
function runTunnel(port, onState) {
  let child = null
  let failures = 0
  let stopped = false
  let url = ''
  let lastStart = 0

  const start = () => {
    if (stopped) return
    lastStart = Date.now()
    url = ''
    onState({ url: '', connected: false })
    const binary = cloudflaredPath()
    log(`starting ${binary}`)
    // An empty config file keeps a named tunnel's settings in ~/.cloudflared from taking over this quick tunnel.
    const empty = path.join(HOME, 'cloudflared.yml')
    if (!fs.existsSync(empty)) fs.writeFileSync(empty, '{}\n')
    // QUIC, cloudflared's default, runs over UDP, which home and office networks often drop or throttle; the tunnel
    // then reconnects and cuts every connection in flight. HTTP/2 over TCP holds up; "protocol": "quic" switches back.
    const protocol = ['http2', 'quic', 'auto'].includes(currentSettings().protocol) ? currentSettings().protocol : 'http2'
    child = spawn(binary, ['tunnel', '--no-autoupdate', '--config', empty, '--protocol', protocol, '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const read = chunk => {
      for (const line of String(chunk).split('\n')) {
        if (!line.trim()) continue
        console.log(`cloudflared: ${line.trimEnd()}`)
        const found = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(line)
        if (found && !url) {
          url = found[0]
          onState({ url, connected: false })
        }
        if (/Registered tunnel connection/i.test(line) && url) onState({ url, connected: true })
      }
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.on('error', error => log(`cloudflared could not start: ${error.message}`))
    child.on('close', code => {
      child = null
      if (stopped) return
      // Back off when it keeps failing, so a network outage does not spin.
      const quick = Date.now() - lastStart < 60_000
      failures = quick ? failures + 1 : 0
      const delay = Math.min(60_000, 2_000 * 2 ** Math.min(failures, 5))
      log(`cloudflared ended (${code}); starting it again in ${delay / 1000} s`)
      onState({ url: '', connected: false })
      setTimeout(start, delay)
    })
  }

  // A quick tunnel can stay up locally while its link has stopped working; check the link itself now and then.
  let misses = 0
  const watch = setInterval(async () => {
    if (!url || !child || Date.now() - lastStart < 120_000) return
    try {
      const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(20_000) })
      const text = await response.text()
      misses = response.ok && text.startsWith('am-proxy') ? 0 : misses + 1
    } catch {
      misses++
    }
    if (misses >= 3) {
      log('the public link stopped answering; starting the tunnel again')
      misses = 0
      child?.kill()
    }
  }, 5 * 60_000)
  watch.unref()

  start()
  return () => {
    stopped = true
    clearInterval(watch)
    child?.kill()
  }
}

/** In the background the server writes its own log: it has no output of its own (see start). */
function logToFile() {
  const stream = fs.createWriteStream(LOG, { flags: 'a', mode: 0o600 })
  console.log = console.error = (...parts) => stream.write(format(...parts) + '\n')
  process.on('uncaughtException', error => {
    fs.appendFileSync(LOG, `${new Date().toISOString()} stopped: ${error.stack ?? error}\n`)
    process.exit(1)
  })
}

async function serve() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 })
  if (process.env.AM_PROXY_DETACHED === '1') logToFile()
  const other = running()
  if (other && other.pid !== process.pid) {
    console.error(`am-proxy already runs (process ${other.pid}).`)
    process.exit(1)
  }
  currentSettings()
  const server = createProxy()
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  let state = { pid: process.pid, port, url: '', connected: false, since: new Date().toISOString(), version: VERSION }
  writeJson(STATE, state)
  log(`am-proxy ${VERSION} listening on 127.0.0.1:${port}`)
  const stop = runTunnel(port, change => {
    state = { ...state, ...change, changed: new Date().toISOString() }
    writeJson(STATE, state)
    if (change.url && change.connected) log(`public link ${change.url}`)
  })
  const quit = () => {
    stop()
    if (readJson(STATE)?.pid === process.pid) fs.rmSync(STATE, { force: true })
    server.close()
    setTimeout(() => process.exit(0), 500).unref()
  }
  process.on('SIGTERM', quit)
  process.on('SIGINT', quit)
  process.on('SIGHUP', () => {})
}

// ── Commands ──────────────────────────────────────────────────────────────────────────────────────────────────────

function proxyAddress(state, settings = config()) {
  const host = new URL(state.url).host
  return `wss://${encodeURIComponent(settings.username)}:${encodeURIComponent(settings.password)}@${host}`
}

/** Whether the public link answers, from this machine. */
async function reachable(url) {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(10_000) })
    return response.ok && (await response.text()).startsWith('am-proxy')
  } catch {
    return false
  }
}

function printInfo(state) {
  const settings = config()
  console.log(`
am-proxy is running.

  Proxy:     ${proxyAddress(state, settings)}
  Link:      ${state.url}
  User:      ${settings.username}
  Password:  ${settings.password}

Paste the Proxy line into Account Manager: Proxies > Add, or an account's Network tab.
The link changes whenever the server or its tunnel restarts; "am-proxy proxy" prints the current one.`)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Wait until the server has a public link that answers. */
async function waitReady(timeoutMs, quiet) {
  const deadline = Date.now() + timeoutMs
  let shown = ''
  while (Date.now() < deadline) {
    const state = running()
    if (!state) return null
    if (state.url && state.connected) {
      if (await reachable(state.url)) return state
      if (!quiet && shown !== state.url) {
        shown = state.url
        console.log(`Waiting for ${state.url} to answer...`)
      }
    }
    await sleep(1000)
  }
  return running()
}

async function start(args) {
  const quiet = args.includes('--quiet')
  let state = running()
  if (!state) {
    fs.mkdirSync(HOME, { recursive: true, mode: 0o700 })
    config()
    // Start fresh logs when they grow large.
    try { if (fs.statSync(LOG).size > 5 * 1024 * 1024) fs.renameSync(LOG, `${LOG}.1`) } catch {}
    const env = { ...process.env, AM_PROXY_HOME: HOME, AM_PROXY_DETACHED: '1' }
    if (WINDOWS) {
      // A program Node starts on Windows inherits every handle that can be passed on, the pipe capturing this
      // command's output among them, which would then never end. Start-Process starts the server apart from that.
      const quote = text => `'${text.replace(/'/g, "''")}'`
      const command = `Start-Process -FilePath ${quote(process.execPath)} -ArgumentList ${quote(`"${SELF}"`)}, 'serve' -WorkingDirectory ${quote(HOME)} -WindowStyle Hidden`
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env, stdio: 'ignore', windowsHide: true })
    } else {
      spawn(process.execPath, [SELF, 'serve'], { detached: true, stdio: 'ignore', cwd: HOME, env }).unref()
    }
    if (!quiet) console.log('Starting am-proxy...')
    for (let i = 0; i < 150 && !running(); i++) await sleep(100)
    state = running()
    if (!state) {
      console.error(`am-proxy did not start. Its log, ${LOG}, says:\n`)
      console.error(tail(20))
      process.exit(1)
    }
  } else if (quiet) return
  state = await waitReady(90_000, quiet)
  if (quiet) return
  if (!state) {
    console.error(`am-proxy stopped. Its log, ${LOG}, says:\n`)
    console.error(tail(20))
    process.exit(1)
  }
  if (!state.url || !state.connected) {
    console.error(`am-proxy runs, but Cloudflare has not opened its tunnel yet. Run "am-proxy status" in a minute; the log is ${LOG}.`)
    process.exit(1)
  }
  printInfo(state)
  if (!(await reachable(state.url))) console.log('\nThe link does not answer from this computer yet; it usually does within a minute. "am-proxy status" checks again.')
}

async function status() {
  const state = running()
  if (!state) {
    console.log('am-proxy is not running. Start it with "am-proxy start".')
    process.exit(3)
  }
  if (!state.url) {
    console.log(`am-proxy runs (process ${state.pid}) but has no public link yet; Cloudflare's tunnel is starting.`)
    return
  }
  const ok = await reachable(state.url)
  printInfo(state)
  console.log(ok ? '\nThe link answers.' : `\nThe link does not answer from here yet. If that lasts, see ${LOG}.`)
}

async function stop({ quiet = false } = {}) {
  const state = running()
  if (!state) {
    if (!quiet) console.log('am-proxy is not running.')
    return
  }
  if (WINDOWS) {
    // Windows has no signal to ask a process to finish; end the server and its cloudflared together.
    try { execFileSync('taskkill', ['/PID', String(state.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch {}
  } else {
    process.kill(state.pid, 'SIGTERM')
    for (let i = 0; i < 50 && alive(state.pid); i++) await sleep(100)
    if (alive(state.pid)) process.kill(state.pid, 'SIGKILL')
  }
  fs.rmSync(STATE, { force: true })
  if (!quiet) console.log('am-proxy stopped.')
}

function tail(lines) {
  try {
    return fs.readFileSync(LOG, 'utf8').trimEnd().split('\n').slice(-lines).join('\n')
  } catch {
    return '(no log yet)'
  }
}

function logs(args) {
  console.log(tail(Number(args.find(arg => /^\d+$/.test(arg))) || 50))
  if (!args.includes('-f') && !args.includes('--follow')) return
  let size = fs.existsSync(LOG) ? fs.statSync(LOG).size : 0
  setInterval(() => {
    if (!fs.existsSync(LOG)) return
    const now = fs.statSync(LOG).size
    if (now < size) size = 0
    if (now === size) return
    const fd = fs.openSync(LOG, 'r')
    const buffer = Buffer.alloc(now - size)
    fs.readSync(fd, buffer, 0, buffer.length, size)
    fs.closeSync(fd)
    process.stdout.write(buffer)
    size = now
  }, 500)
}

async function credentials(args) {
  if (args.includes('--reset')) {
    const settings = config()
    writeJson(CONFIG, { ...settings, password: newPassword() })
    console.log('A new password is set; the old one no longer works. Update the proxy in Account Manager.')
  }
  const state = running()
  const settings = config()
  if (state?.url) console.log(`\n  Proxy:     ${proxyAddress(state, settings)}`)
  console.log(`  User:      ${settings.username}\n  Password:  ${settings.password}`)
}

function printProxy() {
  const state = running()
  if (!state?.url) {
    console.error('am-proxy has no public link: it is not running, or its tunnel is starting.')
    process.exit(1)
  }
  console.log(proxyAddress(state))
}

async function uninstall() {
  await stop({ quiet: true })
  if (WINDOWS) return uninstallWindows()
  const wrapper = path.join(os.homedir(), '.local', 'bin', 'am-proxy')
  try {
    const current = execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const kept = current.split('\n').filter(line => !line.includes('# am-proxy')).join('\n')
    if (kept !== current) execFileSync('crontab', ['-'], { input: kept.trimEnd() ? `${kept.trimEnd()}\n` : '' })
  } catch {}
  fs.rmSync(wrapper, { force: true })
  fs.rmSync(HOME, { recursive: true, force: true })
  console.log('am-proxy is removed.')
}

/** Remove the sign-in task, the PATH entry and the folder (which holds the Node.js running this, so it goes last). */
function uninstallWindows() {
  const settings = readJson(CONFIG) ?? {}
  const task = settings.autostartTask || 'am-proxy'
  const script = [
    `Unregister-ScheduledTask -TaskName '${task.replace(/'/g, "''")}' -Confirm:$false -ErrorAction SilentlyContinue`,
    `Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name '${task.replace(/'/g, "''")}' -ErrorAction SilentlyContinue`,
    `$path = [Environment]::GetEnvironmentVariable('Path', 'User')`,
    `if ($path) { [Environment]::SetEnvironmentVariable('Path', (($path -split ';') | Where-Object { $_ -and $_.TrimEnd('\\') -ne '${HOME.replace(/'/g, "''")}' }) -join ';', 'User') }`,
  ].join('; ')
  try { execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true }) } catch {}
  // This Node.js may live in the folder, and Windows keeps a running program's files; delete it once this has exited.
  spawn('cmd.exe', ['/d', '/c', `ping -n 3 127.0.0.1 >nul & rmdir /s /q "${HOME}"`], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true, cwd: os.tmpdir() }).unref()
  console.log('am-proxy is removed.')
}

/** For the installers: set one value in config.json, keeping the rest (the user and password among them). */
function setConfig([key, value]) {
  if (!['cloudflared', 'autostartTask'].includes(key)) {
    console.error(`Unknown setting "${key}".`)
    process.exit(2)
  }
  writeJson(CONFIG, { ...config(), [key]: value })
}

const HELP = `am-proxy ${VERSION}: a proxy for Account Manager, reachable through a Cloudflare quick tunnel.

  am-proxy start                 start in the background and print the proxy address
  am-proxy status                whether it runs, its address and whether the link answers
  am-proxy proxy                 print only the proxy address (wss://user:password@....trycloudflare.com)
  am-proxy credentials [--reset] print the user and password; --reset sets a new password
  am-proxy restart               stop and start again (the link changes)
  am-proxy stop                  stop it
  am-proxy logs [N] [-f]         the last N lines of its log; -f keeps following it
  am-proxy uninstall             stop it and remove it, its settings and its autostart
  am-proxy serve                 run in the foreground (what start runs in the background)

Files are in ${HOME}. In config.json, "allowPrivate": true lets the proxy reach this machine's own networks, and
"protocol": "quic" (or "auto") carries the tunnel over UDP instead of TCP; restart after changing them.`

const [command = 'help', ...args] = process.argv.slice(2)
switch (command) {
  case 'start': await start(args); break
  case 'serve': await serve(); break
  case 'status': await status(); break
  case 'stop': await stop(); break
  case 'restart': await stop({ quiet: true }); await start(args); break
  case 'proxy': printProxy(); break
  case 'credentials': await credentials(args); break
  case 'logs': logs(args); break
  case 'uninstall': await uninstall(); break
  case '_set': setConfig(args); break
  case 'version': case '--version': console.log(VERSION); break
  case 'help': case '--help': case '-h': console.log(HELP); break
  default:
    console.error(`Unknown command "${command}".\n\n${HELP}`)
    process.exit(2)
}
