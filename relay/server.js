// Посредник для совместной игры «Стрелы Лориэна»: общее поле на 2–5 игроков.
// Без внешних зависимостей. Слушает только 127.0.0.1, наружу отдаёт nginx по пути /elf-api/.
// Хост (слот 0) ведёт симуляцию и шлёт снимок поля, остальные (слоты 1–4) шлют выстрелы и натяжение.
// Комнаты живут 2 часа в памяти.
const http = require('http');
const crypto = require('crypto');

const PORT = +process.env.PORT || 3400;
const HOST = process.env.HOST || '127.0.0.1';
const TTL = 2 * 3600 * 1000;
const MAX_ROOMS = 300;
const MAX_PLAYERS = 5;
const MAX_BODY = 2048;
const MAX_SNAP = 32768;
const HEROES = ['lir', 'orod', 'las', 'gand', 'arag'];
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const rooms = new Map(); // code -> { created, players:[{slot,name,hero,token}], snap, inbox, pulls, results:[] }
const tokens = new Map(); // token -> { code, slot }

function dropRoom(code) {
  const room = rooms.get(code);
  if (!room) return;
  for (const p of room.players) tokens.delete(p.token);
  rooms.delete(code);
}
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) if (now - room.created > TTL) dropRoom(code);
}, 60000).unref();

function makeCode() {
  let s = '';
  for (let i = 0; i < 4; i++) s += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  return s;
}
function cleanName(n) {
  return String(n || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 10);
}
function validHero(h) {
  return HEROES.includes(h) ? h : 'lir';
}
function cleanNum(n, max) {
  const v = Math.floor(Number(n));
  return Number.isFinite(v) ? Math.min(max, Math.max(0, v)) : 0;
}
function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req, res, cb, max = MAX_BODY) {
  let data = '';
  let tooBig = false;
  req.on('data', (c) => {
    data += c;
    if (data.length > max) { tooBig = true; req.destroy(); }
  });
  req.on('end', () => {
    if (tooBig) return;
    let body = null;
    try { body = JSON.parse(data || '{}'); } catch (e) { body = null; }
    if (!body || typeof body !== 'object') return send(res, 400, { error: 'Некорректный запрос' });
    cb(body);
  });
}
function roomOf(token) {
  const t = tokens.get(String(token || ''));
  if (!t) return null;
  const room = rooms.get(t.code);
  if (!room) return null;
  return { room, slot: t.slot, code: t.code };
}
function publicPlayers(room) {
  return room.players.map((p) => ({ slot: p.slot, name: p.name, hero: p.hero }));
}
// Совместимость с двумя игроками: поля host/guest для слотов 0 и 1.
function pairOf(room, key) {
  const out = {};
  const h = room.players[0], g = room.players[1];
  out.host = h ? key(h.slot) : null;
  out.guest = g ? key(g.slot) : null;
  return out;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname.replace(/^\/elf-api/, '') || '/';

  if (req.method === 'POST' && path === '/create') {
    return readBody(req, res, (b) => {
      if (rooms.size >= MAX_ROOMS) return send(res, 503, { error: 'Сервер занят, попробуйте позже' });
      let code;
      do { code = makeCode(); } while (rooms.has(code));
      const token = crypto.randomBytes(16).toString('hex');
      const name = cleanName(b.name) || 'Игрок 1';
      const hero = validHero(b.hero);
      rooms.set(code, {
        created: Date.now(),
        players: [{ slot: 0, name, hero, token }],
        snap: null,
        inbox: [],
        pulls: {},
        results: {},
      });
      tokens.set(token, { code, slot: 0 });
      send(res, 200, { code, token, slot: 0, role: 'host' });
    });
  }

  if (req.method === 'POST' && path === '/join') {
    return readBody(req, res, (b) => {
      const code = String(b.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) return send(res, 404, { error: 'Комната с таким кодом не найдена' });
      if (room.players.length >= MAX_PLAYERS) return send(res, 409, { error: 'Комната заполнена' });
      const hero = validHero(b.hero);
      if (room.players.some((p) => p.hero === hero)) {
        return send(res, 409, { error: 'Этот герой уже занят другим игроком' });
      }
      const slot = room.players.length;
      const token = crypto.randomBytes(16).toString('hex');
      room.players.push({ slot, name: cleanName(b.name) || 'Игрок ' + (slot + 1), hero, token });
      tokens.set(token, { code, slot });
      send(res, 200, {
        code, token, slot, role: slot === 0 ? 'host' : 'guest',
        hostHero: room.players[0].hero,
        players: publicPlayers(room),
      });
    });
  }

  if (req.method === 'POST' && path === '/result') {
    return readBody(req, res, (b) => {
      const r = roomOf(b.token);
      if (!r) return send(res, 404, { error: 'Комната не найдена' });
      if (!r.room.results[r.slot]) {
        r.room.results[r.slot] = { s: cleanNum(b.s, 10000000), w: cleanNum(b.w, 999) };
      }
      send(res, 200, { ok: true });
    });
  }

  if (req.method === 'POST' && path === '/sync') {
    return readBody(req, res, (b) => {
      const r = roomOf(b.token);
      if (!r || r.slot !== 0) return send(res, 404, { error: 'Комната не найдена' });
      r.room.snap = b.snap && typeof b.snap === 'object' ? b.snap : null;
      const inputs = r.room.inbox.splice(0);
      send(res, 200, { inputs, pulls: r.room.pulls, players: publicPlayers(r.room) });
    }, MAX_SNAP);
  }

  if (req.method === 'POST' && path === '/input') {
    return readBody(req, res, (b) => {
      const r = roomOf(b.token);
      if (!r || r.slot === 0) return send(res, 404, { error: 'Комната не найдена' });
      if (b.type === 'pull') {
        const clamp = (v) => Math.max(-14, Math.min(14, Number(v) || 0));
        r.room.pulls[r.slot] = { vx: clamp(b.vx), vy: clamp(b.vy) };
        return send(res, 200, { ok: true });
      }
      if (['shot', 'pick', 'rr'].includes(b.type) && r.room.inbox.length < 80) {
        r.room.inbox.push({
          type: b.type,
          slot: r.slot,
          ux: Math.max(-1, Math.min(1, Number(b.ux) || 0)),
          uy: Math.max(-1, Math.min(1, Number(b.uy) || 0)),
          pw: Math.max(0, Math.min(1, Number(b.pw) || 0)),
          i: Math.max(0, Math.min(2, Math.floor(Number(b.i) || 0))),
        });
      }
      send(res, 200, { ok: true });
    });
  }

  if (req.method === 'GET' && path === '/view') {
    const r = roomOf(url.searchParams.get('token'));
    if (!r || r.slot === 0) return send(res, 404, { error: 'Комната не найдена' });
    return send(res, 200, { snap: r.room.snap, players: publicPlayers(r.room) });
  }

  if (req.method === 'GET' && path === '/rooms') {
    const list = [];
    for (const [code, room] of rooms) {
      if (room.players.length < MAX_PLAYERS) {
        list.push({
          code,
          name: room.players[0].name,
          hero: room.players[0].hero,
          count: room.players.length,
          taken: room.players.map((p) => p.hero),
          max: MAX_PLAYERS,
          minutes: Math.round((Date.now() - room.created) / 60000),
        });
      }
    }
    return send(res, 200, { rooms: list.slice(-20).reverse() });
  }

  if (req.method === 'GET' && path === '/state') {
    const r = roomOf(url.searchParams.get('token'));
    if (!r) return send(res, 404, { error: 'Комната не найдена' });
    const { room } = r;
    const players = publicPlayers(room);
    const done = room.players.length > 0 && room.players.every((p) => room.results[p.slot]);
    const names = pairOf(room, (s) => room.players[s].name);
    const heroes = pairOf(room, (s) => room.players[s].hero);
    const posted = pairOf(room, (s) => !!room.results[s]);
    const scores = done ? pairOf(room, (s) => room.results[s].s) : null;
    const waves = done ? pairOf(room, (s) => room.results[s].w) : null;
    return send(res, 200, {
      code: r.code,
      players,
      count: players.length,
      joined: players.length > 1,
      names,
      heroes,
      posted,
      done,
      scores,
      waves,
    });
  }

  send(res, 404, { error: 'Нет такого пути' });
});

server.listen(PORT, HOST, () => {
  console.log('elf-relay listening on ' + HOST + ':' + PORT);
});
