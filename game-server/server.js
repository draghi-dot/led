const express = require('express')
const { WebSocketServer } = require('ws')
const http = require('http')
const path = require('path')
const os = require('os')
const { randomUUID } = require('crypto')
const dgram = require('dgram')

// ── Python Simulator UDP bridge ──────────────────────────────────────────────
// Read ports from the same config file Simulator.py uses (../matrix_sim_config.json)
let _simCfg = {}
try {
  _simCfg = JSON.parse(require('fs').readFileSync(
    path.join(__dirname, '..', 'matrix_sim_config.json'), 'utf8'
  ))
} catch {}
const SIM_TARGET_PORT = _simCfg.recv_port ?? 5005  // Simulator listens here  (we SEND frames)
const SIM_LISTEN_PORT = _simCfg.send_port ?? 5006  // Simulator sends here    (we LISTEN)

const simSock = dgram.createSocket('udp4')
simSock.bind(SIM_LISTEN_PORT, () => {
  console.log(`  UDP bridge: target=:${SIM_TARGET_PORT}  listen=:${SIM_LISTEN_PORT}`)
})
simSock.on('error', (err) => { console.log('  UDP socket error:', err.message) })

// Convert 16x32 hex-color grid → 1536-byte frame buffer (GRB channel-interleaved)
function gridToFrameBuffer(grid) {
  const buf = Buffer.alloc(64 * 24)  // LEDS_PER_CH(64) * 24 = 1536 bytes
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 16; x++) {
      let r = 0, g = 0, b = 0
      const c = grid[y]?.[x]
      if (c && typeof c === 'string' && c.length >= 7 && c[0] === '#') {
        r = parseInt(c.slice(1, 3), 16) || 0
        g = parseInt(c.slice(3, 5), 16) || 0
        b = parseInt(c.slice(5, 7), 16) || 0
      }
      const channel  = Math.floor(y / 4)
      const rowInCh  = y % 4
      const ledPos   = rowInCh * 16 + (rowInCh % 2 === 0 ? x : 15 - x)
      const offset   = ledPos * 24 + channel
      buf[offset]      = g   // c1 = G (simulator swaps to r=c2, g=c1)
      buf[offset +  8] = r   // c2 = R
      buf[offset + 16] = b   // c3 = B
    }
  }
  return buf
}

function makeSimPkt(cmdType, payload = Buffer.alloc(0), pktIdx = 0) {
  const hdr = Buffer.alloc(14)
  hdr[0] = 0x75
  hdr.writeUInt16BE(cmdType, 8)
  hdr.writeUInt16BE(pktIdx, 10)
  const pkt = Buffer.concat([hdr, payload, Buffer.alloc(2)])
  let sum = 0
  for (let i = 0; i < pkt.length - 1; i++) sum += pkt[i]
  pkt[pkt.length - 1] = sum & 0xFF
  return pkt
}

function sendFrameToSim(grid) {
  const fb = gridToFrameBuffer(grid)
  const pkts = [
    makeSimPkt(0x3344),                          // Start Frame
    makeSimPkt(0x8877, fb.slice(0, 984), 1),    // Data chunk 1
    makeSimPkt(0x8877, fb.slice(984),    2),    // Data chunk 2
    makeSimPkt(0x5566),                          // End Frame
  ]
  for (const p of pkts) {
    simSock.send(p, SIM_TARGET_PORT, '127.0.0.1', (err) => {
      if (err) console.log('  UDP send error:', err.message)
    })
  }
}

// Forward Simulator click triggers → display
simSock.on('message', (data) => {
  if (data.length >= 2 && data[0] === 0x88 && data[1] === 0x01) {
    const triggers = []
    for (let ch = 0; ch < 8; ch++) {
      const base = 2 + ch * 171
      if (base + 65 > data.length) continue
      for (let led = 0; led < 64; led++) {
        if (data[base + 1 + led] === 0xCC) {
          const row = Math.floor(led / 16)
          const x = row % 2 === 0 ? (led % 16) : (15 - led % 16)
          const y = ch * 4 + row
          triggers.push({ x, y })
        }
      }
    }
    if (triggers.length > 0) sendDisplay({ type: 'sim_input', triggers })
  }
})

const app = express()
const server = http.createServer(app)
const wss = new WebSocketServer({ server })

app.use(express.static(path.join(__dirname, 'public')))

function getLocalIP() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const addr of ifaces) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address
    }
  }
  return 'localhost'
}

// ── Client tracking ────────────────────────────────────────────────────────
const clients = new Set()
let displayWs = null
const teams    = { 1: new Set(), 2: new Set() }  // team -> Set of ws
const wsInfo   = new Map()                        // ws -> { team, name }
const mcPlayers = new Map()                       // ws -> { id, name, color }

function joinTeam(ws, teamNum, name) {
  teams[teamNum].add(ws)
  wsInfo.set(ws, { team: teamNum, name })
}

function leaveTeam(ws) {
  const info = wsInfo.get(ws)
  if (!info) return null
  teams[info.team].delete(ws)
  wsInfo.delete(ws)
  return info.team
}

// ── Game phase state (server is source of truth for lobby/vote) ────────────
let phase      = 'lobby'
let currentMapIdx = 0
const teamReady = { 1: false, 2: false }
let mapVotes    = [0, 0, 0]
const mapVoteBy = { 1: null, 2: null }
let voteTimer   = null

const MAPS = ['desert', 'haunted', 'battle']

function teamCounts() {
  return { p1: teams[1].size, p2: teams[2].size }
}

// Send to everyone (phones + display)
function broadcastAll(obj) {
  const str = JSON.stringify(obj)
  for (const c of clients) {
    if (c.readyState === 1) c.send(str)
  }
}

// Send only to phones (exclude display)
function broadcastPhones(obj) {
  const str = JSON.stringify(obj)
  for (const c of clients) {
    if (c !== displayWs && c.readyState === 1) c.send(str)
  }
}

// Send only to display
function sendDisplay(obj) {
  if (displayWs?.readyState === 1) displayWs.send(JSON.stringify(obj))
}

function sendLobbyPhase(target) {
  const msg = {
    type: 'game_phase', phase: 'lobby',
    ready:  { p1: teamReady[1], p2: teamReady[2] },
    counts: teamCounts(),
  }
  if (target) target.send(JSON.stringify(msg))
  else broadcastAll(msg)
}

function resolveVote() {
  clearTimeout(voteTimer); voteTimer = null
  const maxV = Math.max(...mapVotes)
  const tied = [0,1,2].filter(i => mapVotes[i] === maxV)
  const mapIdx = tied[Math.floor(Math.random() * tied.length)]
  phase = 'playing'
  currentMapIdx = mapIdx
  console.log(`  Map resolved: ${MAPS[mapIdx]}`)
  broadcastAll({ type: 'game_phase', phase: 'playing', mapIdx })
}

function startVote() {
  phase = 'vote'
  mapVotes = [0, 0, 0]
  mapVoteBy[1] = null
  mapVoteBy[2] = null
  broadcastAll({ type: 'game_phase', phase: 'vote', countdown: 10 })
  voteTimer = setTimeout(resolveVote, 10000)
}

function resetToLobby() {
  clearTimeout(voteTimer); voteTimer = null
  phase = 'lobby'
  teamReady[1] = false
  teamReady[2] = false
  mapVotes = [0, 0, 0]
  mapVoteBy[1] = null
  mapVoteBy[2] = null
  sendLobbyPhase(null)  // broadcast to all
}

// ── WebSocket connections ──────────────────────────────────────────────────
wss.on('connection', ws => {
  clients.add(ws)
  console.log(`+ connected (${clients.size} total)`)

  ws.on('message', raw => {
    const str = raw.toString()
    let m
    try { m = JSON.parse(str) } catch { return }

    // ── Display registration ─────────────────────────────────────────────
    if (m.type === 'display_connect') {
      displayWs = ws
      console.log('  display registered')
      // Sync current phase to display so it works even if it connects mid-game
      if (phase === 'lobby')   sendLobbyPhase(ws)
      else if (phase === 'vote')    ws.send(JSON.stringify({ type: 'game_phase', phase: 'vote', countdown: 10 }))
      else if (phase === 'playing') ws.send(JSON.stringify({ type: 'game_phase', phase: 'playing', mapIdx: currentMapIdx }))
      return
    }

    // ── Phone joins a team ───────────────────────────────────────────────
    if (m.type === 'hello') {
      const teamNum = m.team === 2 ? 2 : 1
      joinTeam(ws, teamNum, m.name || 'Player')
      const count = teams[teamNum].size
      console.log(`  Team ${teamNum} joined: "${m.name}" (${count} on team)`)

      // Tell phone which team it got and send current phase
      ws.send(JSON.stringify({ type: 'assigned', player: teamNum }))

      // Notify display of new team member
      sendDisplay({ type: 'player_joined', player: teamNum, name: m.name, count })

      // Send current phase to the new phone
      if (phase === 'lobby') {
        ws.send(JSON.stringify({
          type: 'game_phase', phase: 'lobby',
          ready:  { p1: teamReady[1], p2: teamReady[2] },
          counts: teamCounts(),
        }))
      } else if (phase === 'vote') {
        ws.send(JSON.stringify({ type: 'game_phase', phase: 'vote', countdown: 10 }))
      } else if (phase === 'playing') {
        ws.send(JSON.stringify({ type: 'game_phase', phase: 'playing' }))
      }
      return
    }

    // ── Ready up (server manages this) ──────────────────────────────────
    if (m.type === 'ready_up') {
      if (phase !== 'lobby') return
      const teamNum = m.player
      if (teamReady[teamNum]) return  // already ready
      teamReady[teamNum] = true
      console.log(`  Team ${teamNum} ready  (${teamReady[1] ? '✓' : '·'} ${teamReady[2] ? '✓' : '·'})`)
      if (teamReady[1] && teamReady[2]) {
        startVote()
      } else {
        // Broadcast updated lobby state so all clients see ready status
        sendLobbyPhase(null)
      }
      return
    }

    // ── Map vote (server manages this) ──────────────────────────────────
    if (m.type === 'vote_map') {
      if (phase !== 'vote') return
      const teamNum = m.player
      if (mapVoteBy[teamNum] !== null) return  // already voted
      mapVoteBy[teamNum] = m.mapIdx
      mapVotes[m.mapIdx]++
      console.log(`  Team ${teamNum} voted: map ${m.mapIdx}`)
      if (mapVoteBy[1] !== null && mapVoteBy[2] !== null) resolveVote()
      return
    }

    // ── Game over (display tells server) ────────────────────────────────
    if (m.type === 'game_over') {
      console.log(`  Game over — winner: ${m.winner}`)
      // Broadcast gameover to phones
      broadcastPhones({ type: 'game_phase', phase: 'gameover' })
      // Reset after short delay so phones see the result
      setTimeout(resetToLobby, 4000)
      return
    }

    // ── Simulator frame (display → UDP to Python Simulator.py) ──────────
    if (m.type === 'sim_frame') {
      if (!global._sfCount) global._sfCount = 0
      global._sfCount++
      if (global._sfCount === 1) console.log('  sim_frame: first frame received from display ✓')
      if (Array.isArray(m.grid)) sendFrameToSim(m.grid)
      return   // do NOT relay to phones
    }

    // ── Musical Chairs: player join ──────────────────────────────────────
    if (m.type === 'mc_join') {
      const id = randomUUID()
      const info = { id, name: m.name || 'Player', color: m.color || '#ff4444' }
      mcPlayers.set(ws, info)
      ws.send(JSON.stringify({ type: 'mc_assigned', id }))
      sendDisplay({ type: 'mc_player_joined', id, name: info.name, color: info.color })
      console.log(`  MC player joined: "${info.name}" (${mcPlayers.size} total)`)
      return
    }

    // ── Musical Chairs: key input (add player id before relay) ───────────
    if (m.type === 'mc_key') {
      const info = mcPlayers.get(ws)
      if (!info) return
      sendDisplay({ type: 'mc_key', id: info.id, dir: m.dir, down: m.down })
      return
    }

    // ── Everything else: relay between display and phones ────────────────
    for (const c of clients) {
      if (c !== ws && c.readyState === 1) c.send(str)
    }
  })

  ws.on('close', () => {
    const team = leaveTeam(ws)
    if (displayWs === ws) displayWs = null

    // MC player disconnect
    const mcInfo = mcPlayers.get(ws)
    if (mcInfo) {
      mcPlayers.delete(ws)
      sendDisplay({ type: 'mc_player_left', id: mcInfo.id })
      console.log(`  MC player left: "${mcInfo.name}" (${mcPlayers.size} remaining)`)
    }

    clients.delete(ws)
    console.log(`- disconnected (${clients.size} total)`)

    if (team !== null) {
      const count = teams[team].size
      console.log(`  Team ${team} now has ${count} players`)
      sendDisplay({ type: 'player_left', player: team, count })

      // If a team goes empty during lobby, clear their ready state
      if (count === 0 && phase === 'lobby') {
        teamReady[team] = false
        sendLobbyPhase(null)
      }
      // If a team goes empty during vote/playing, reset to lobby
      if (count === 0 && (phase === 'vote' || phase === 'playing')) {
        console.log(`  Team ${team} empty — resetting to lobby`)
        resetToLobby()
      }
    }
  })
})

const PORT = process.env.PORT || 3001
server.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIP()
  console.log(`\n  Game relay server ready`)
  console.log(`  Display  → http://localhost:${PORT}`)
  console.log(`  Phone    → http://${ip}:${PORT}\n`)
})
