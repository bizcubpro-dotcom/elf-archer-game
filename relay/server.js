// Посредник для режима «два игрока по сети» игры «Стрелы Лориэна».
// Без внешних зависимостей. Слушает только 127.0.0.1, наружу отдаёт nginx по пути /elf-api/.
// Комнаты живут 2 часа в памяти, результаты хранятся только пока жива комната.
const http = require('http');
const crypto = require('crypto');

const PORT = +process.env.PORT || 3400;
const HOST = process.env.HOST || '127.0.0.1';
const TTL = 2 * 3600 * 1000;
const MAX_ROOMS = 300;
const MAX_BODY = 2048;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const rooms = new Map(); // code -> { created, names:{host,guest}, tokens:{host,guest}, results:{host,guest} }
const tokens = new Map(); // token -> { code, role }

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.created > TTL) {
      for (const role of ['host', 'guest']) if (room.tokens[role]) tokens.delete(room.tokens[role]);
      rooms.delete(code);
    }
  }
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
  return ['lir', 'orod', 'las', 'gand'].includes(h) ? h : 'lir';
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
  return { room, role: t.role, code: t.code };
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
        heroes: { host: hero, guest: null },
        snap: null,
        inbox: [],
        pull: null,
        names: { host: name, guest: '' },
        tokens: { host: token, guest: null },
        results: { host: null, guest: null },
      });
      tokens.set(token, { code, role: 'host' });
      send(res, 200, { code, token, role: 'host' });
    });
  }

  if (req.method === 'POST' && path === '/join') {
    return readBody(req, res, (b) => {
      const code = String(b.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) return send(res, 404, { error: 'Комната с таким кодом не найдена' });
      if (room.tokens.guest) return send(res, 409, { error: 'Комната уже занята' });
      const hero = validHero(b.hero);
      if (room.heroes.host === hero) return send(res, 409, { error: 'Этот герой уже занят соперником' });
      room.heroes.guest = hero;
      const token = crypto.randomBytes(16).toString('hex');
      room.tokens.guest = token;
      room.names.guest = cleanName(b.name) || 'Игрок 2';
      tokens.set(token, { code, role: 'guest' });
      send(res, 200, { code, token, role: 'guest', hostHero: room.heroes.host });
    });
  }

  if (req.method === 'POST' && path === '/result') {
    return readBody(req, res, (b) => {
      const r = roomOf(b.token);
      if (!r) return send(res, 404, { error: 'Комната не найдена' });
      if (!r.room.results[r.role]) {
        r.room.results[r.role] = { s: cleanNum(b.s, 10000000), w: cleanNum(b.w, 999) };
      }
      send(res, 200, { ok: true });
    });
  }

  /* совместная игра: хост шлёт состояние поля, гость шлёт выстрелы и натяжение */
  if (req.method === 'POST' && path === '/sync') {
    return readBody(req, res, (b) => {
      const r = roomOf(b.token);
      if (!r || r.role !== 'host') return send(res, 404, { error: 'Комната не найдена' });
      r.room.snap = b.snap && typeof b.snap === 'object' ? b.snap : null;
      const inputs = r.room.inbox.splice(0);
      send(res, 200, { inputs, pull: r.room.pull });
    }, 32768);
  }

  if (req.method === 'POST' && path === '/input') {
    return readBody(req, res, (b) => {
      const r = roomOf(b.token);
      if (!r || r.role !== 'guest') return send(res, 404, { error: 'Комната не найдена' });
      if (b.type === 'pull') {
        const clamp = (v) => Math.max(-14, Math.min(14, Number(v) || 0));
        r.room.pull = { vx: clamp(b.vx), vy: clamp(b.vy) };
        return send(res, 200, { ok: true });
      }
      if (['shot', 'pick', 'rr'].includes(b.type) && r.room.inbox.length < 50) {
        r.room.inbox.push({
          type: b.type,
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
    if (!r || r.role !== 'guest') return send(res, 404, { error: 'Комната не найдена' });
    return send(res, 200, { snap: r.room.snap });
  }

  if (req.method === 'GET' && path === '/rooms') {
    const list = [];
    for (const [code, room] of rooms) {
      if (!room.tokens.guest) {
        list.push({ code, name: room.names.host, hero: room.heroes.host, minutes: Math.round((Date.now() - room.created) / 60000) });
      }
    }
    return send(res, 200, { rooms: list.slice(-20).reverse() });
  }

  if (req.method === 'GET' && path === '/state') {
    const r = roomOf(url.searchParams.get('token'));
    if (!r) return send(res, 404, { error: 'Комната не найдена' });
    const { room } = r;
    const done = !!(room.results.host && room.results.guest);
    return send(res, 200, {
      code: r.code,
      names: room.names,
      joined: !!room.tokens.guest,
      heroes: room.heroes,
      posted: { host: !!room.results.host, guest: !!room.results.guest },
      done,
      scores: done ? { host: room.results.host.s, guest: room.results.guest.s } : null,
      waves: done ? { host: room.results.host.w, guest: room.results.guest.w } : null,
    });
  }

  send(res, 404, { error: 'Нет такого пути' });
});

server.listen(PORT, HOST, () => {
  console.log('elf-relay listening on ' + HOST + ':' + PORT);
});
