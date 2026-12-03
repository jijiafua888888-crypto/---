const http = require('node:http')
const { createHash, randomBytes } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')

const appId = 'tt39f04f4da6c20d2b01'
const { DOUYIN_APP_SECRET, MERIT_DB, PORT = 8000 } = process.env
const port = Number(PORT)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT')
if (!DOUYIN_APP_SECRET || !MERIT_DB) throw new Error('Set DOUYIN_APP_SECRET and MERIT_DB')

const db = new DatabaseSync(MERIT_DB)
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, score INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user TEXT NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS batches (user TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (user, id));
  CREATE INDEX IF NOT EXISTS score_idx ON users (score DESC, id);
  CREATE TABLE IF NOT EXISTS point_progress (
    user TEXT NOT NULL, day TEXT NOT NULL, type TEXT NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY (user, day, type)
  );
  CREATE TABLE IF NOT EXISTS point_batches (user TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (user, id));
  CREATE TABLE IF NOT EXISTS point_totals (id TEXT PRIMARY KEY, score INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS points_rank_idx ON point_totals (score DESC, id);
`)

const types = new Set(['incense', 'muyu', 'songbo', 'beads'])
const digest = value => createHash('sha256').update(value).digest('hex')
const expiry = 7 * 24 * 60 * 60 * 1000

async function readBody(req) {
  let body = ''
  for await (const chunk of req) {
    body += chunk.toString()
    if (body.length > 4096) throw Object.assign(new Error(), { status: 413 })
  }
  try { return JSON.parse(body) || {} } catch {
    throw Object.assign(new Error(), { status: 400 })
  }
}

async function route(req, send) {
  const path = new URL(req.url, 'http://localhost').pathname
  if (req.method === 'GET' && path === '/api/health') return send(200, { ok: true })
  if (req.method === 'POST' && path === '/api/auth/login') {
    const { code } = await readBody(req)
    if (typeof code !== 'string' || !code) return send(400, { error: 'missing_code' })
    const result = await fetch('https://developer.toutiao.com/api/apps/v2/jscode2session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appid: appId, secret: DOUYIN_APP_SECRET.trim(), code }),
      signal: AbortSignal.timeout(8000)
    })
    const response = await result.json().catch(() => null)
    const rawCode = response?.err_no ?? response?.error
    const errorCode = /^-?\d{1,12}$/.test(String(rawCode)) ? Number(rawCode) : null
    const data = response?.data
    const openid = data?.openid
    if (!result.ok || errorCode !== 0 || typeof openid !== 'string' || !openid.trim()) {
      console.warn('Douyin login rejected', { status: result.status, errorCode, hasOpenId: Boolean(openid) })
      return send(result.ok ? 401 : 502, { error: 'douyin_login_failed', douyin_error_code: errorCode })
    }
    const token = randomBytes(32).toString('hex')
    db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now())
    db.prepare('INSERT OR IGNORE INTO users (id) VALUES (?)').run(data.openid)
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(digest(token), data.openid, Date.now() + expiry)
    return send(200, { token })
  }
  const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1]
  const session = token && db.prepare('SELECT user FROM sessions WHERE token = ? AND expires > ?').get(digest(token), Date.now())
  if (!session) return send(401, { error: 'login_required' })

  if (req.method === 'POST' && path === '/api/merit/add') {
    const { id, type, count } = await readBody(req)
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id) || !types.has(type) ||
        !Number.isInteger(count) || count < 1 || count > 100) {
      return send(400, { error: 'invalid_batch' })
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      const batch = db.prepare('INSERT OR IGNORE INTO batches VALUES (?, ?)').run(session.user, id)
      if (batch.changes) db.prepare('UPDATE users SET score = score + ? WHERE id = ?').run(count, session.user)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return send(200, { ok: true })
  }
  if (req.method === 'POST' && path === '/api/points/record') {
    const { id, type, count, day } = await readBody(req)
    const date = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(day) : null
    if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day ||
        typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id) ||
        (type !== 'checkin' && !types.has(type)) || !Number.isInteger(count) || count < 1 || count > 100) {
      return send(400, { error: 'invalid_batch' })
    }

    const goal = type === 'checkin' ? 1 : 1000
    db.exec('BEGIN IMMEDIATE')
    try {
      const batch = db.prepare('INSERT OR IGNORE INTO point_batches VALUES (?, ?)').run(session.user, id)
      if (batch.changes) {
        const previous = db.prepare('SELECT count FROM point_progress WHERE user = ? AND day = ? AND type = ?')
          .get(session.user, day, type)?.count || 0
        const next = Math.min(goal, previous + count)
        if (next > previous) {
          db.prepare('INSERT INTO point_progress VALUES (?, ?, ?, ?) ON CONFLICT(user, day, type) DO UPDATE SET count = excluded.count')
            .run(session.user, day, type, next)
          if (next === goal) db.prepare('INSERT INTO point_totals VALUES (?, 100) ON CONFLICT(id) DO UPDATE SET score = score + 100')
            .run(session.user)
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return send(200, { ok: true })
  }
  if (req.method === 'GET' && (path === '/api/points/ranking' || path === '/api/merit/ranking')) {
    const table = path === '/api/points/ranking' ? 'point_totals' : 'users'
    const rows = db.prepare('SELECT id, score AS count FROM ' + table + ' WHERE score > 0 ORDER BY score DESC, id LIMIT 100').all()
    const { score } = db.prepare('SELECT score FROM ' + table + ' WHERE id = ?').get(session.user) || {}
    const me = score ? db.prepare(
      'SELECT COUNT(*) + 1 AS rank, ? AS count FROM ' + table + ' WHERE score > ? OR (score = ? AND id < ?)'
    ).get(score, score, score, session.user) : null
    return send(200, { rows: rows.map(({ id, count }, index) => ({
      rank: index + 1,
      nickname: '善缘用户 ' + digest(id).slice(0, 8),
      count
    })), me })
  }
  send(404, { error: 'not_found' })
}

http.createServer((req, res) => {
  const send = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(data))
  }
  route(req, send).catch(error => send(error.status || 500, { error: 'request_failed' }))
}).listen(port, '0.0.0.0', () => {
  console.log('Merit API listening on 0.0.0.0:' + port)
})
