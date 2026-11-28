import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import {
  createRoom,
  newRoomId,
  normalizeRoomCode,
  readJson,
  RequestError,
  roomLifetime,
  roomRequest,
  roomRoute,
} from './room-service.mjs';
import { applyStatsEvent, buildStatsReport, createEmptyStats, hashVisitor } from './stats-service.mjs';
import { matchSummaryItem } from './history-service.mjs';

const port = Number(process.env.PORT ?? 8769);
const host = process.env.BIND_HOST ?? '127.0.0.1';
const publicOrigin = process.env.PUBLIC_ORIGIN ? new URL(process.env.PUBLIC_ORIGIN).origin : '';
const rooms = new Map();
const roomLimit = 200;
let statsStore = createEmptyStats();
const matchHistory = [];
const matchDetailRoute = /^\/api\/matches\/([a-z0-9_-]{6,64})$/;

const media = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  png: 'image/png',
};

function json(response, code, data) {
  response.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

function recordEvents(events) {
  if (!events?.length) return;
  for (const ev of events) statsStore = applyStatsEvent(statsStore, ev);
}

async function handleApi(request, response, url) {
  const { method, headers } = request;
  if (method === 'GET' && url.pathname === '/api/health') {
    return json(response, 200, { online: true, publicOrigin });
  }
  if (method === 'GET' && url.pathname === '/api/stats') {
    const days = Number(url.searchParams.get('days') || 30);
    return json(response, 200, buildStatsReport(statsStore, { days }));
  }
  if (method === 'GET' && url.pathname === '/api/matches') {
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') || 30)));
    const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
    return json(response, 200, {
      total: matchHistory.length,
      matches: matchHistory.slice(offset, offset + limit).map(matchSummaryItem),
    });
  }
  const detailMatch = matchDetailRoute.exec(url.pathname);
  if (method === 'GET' && detailMatch) {
    const found = matchHistory.find(m => m.id === detailMatch[1]);
    if (!found) return json(response, 404, { error: '未找到该局战报。' });
    return json(response, 200, { match: found });
  }
  if (method === 'POST' && headers.origin) {
    const sameHost =
      headers.origin === 'https://' + headers.host ||
      headers.origin === 'http://' + headers.host ||
      (publicOrigin && headers.origin === publicOrigin);
    if (!sameHost) throw new RequestError(403, '请从游戏页面打开联机。');
  }
  const visitorHash = method === 'POST'
    ? await hashVisitor(headers['x-visitor-id'] || request.socket.remoteAddress || '')
    : '';

  if (method === 'POST' && url.pathname === '/api/stats/offline') {
    const data = await readJson(headers['content-type'], request);
    recordEvents([{ type: 'offline_game_started', playerCount: data.playerCount, visitorHash }]);
    return json(response, 200, { ok: true });
  }
  if (method === 'POST' && url.pathname === '/api/rooms') {
    const data = await readJson(headers['content-type'], request);
    for (const [id, room] of rooms) {
      if (Date.now() - room.touched >= roomLifetime) rooms.delete(id);
    }
    if (rooms.size >= roomLimit) throw new RequestError(503, '房间数量已达上限，请稍后再试。');
    let id;
    do { id = newRoomId(); } while (rooms.has(id));
    const { room, body, statsEvents } = createRoom(id, data, publicOrigin, visitorHash);
    rooms.set(id, room);
    recordEvents(statsEvents);
    return json(response, 201, body);
  }

  const match = roomRoute.exec(url.pathname);
  if (!match) throw new RequestError(404, '没有找到这个接口。');
  const id = normalizeRoomCode(match[1]);
  const endpoint = match[2];
  const data = method === 'POST' ? await readJson(headers['content-type'], request) : null;
  const result = roomRequest(rooms.get(id), {
    method,
    endpoint,
    data,
    authorization: headers.authorization,
    since: url.searchParams.get('since'),
    publicOrigin,
    visitorHash,
  });
  recordEvents(result.statsEvents);
  if (result.matchRecord) {
    matchHistory.unshift(result.matchRecord);
    if (matchHistory.length > 200) matchHistory.length = 200;
  }
  const current = rooms.get(id);
  if (current && current.members.length === 0) rooms.delete(id);
  return json(response, result.status, result.body);
}

const server = createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'same-origin');
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  );
  try {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await handleApi(request, response, url);
    if (!['GET', 'HEAD'].includes(request.method)) throw new RequestError(405, '请求方式无效。');
    const relative = url.pathname.replace(/^\/undercover\/dist\//, '/').slice(1) || 'index.html';
    if (!/^(?:index\.html|style\.css|(?:app|qr)\.mjs|engine\/[a-z-]+\.mjs)$/.test(relative)) {
      throw new RequestError(404, '没有找到这个页面。');
    }
    const content = await readFile(new URL('./dist/' + relative, import.meta.url));
    const extension = relative.split('.').at(-1);
    response.writeHead(200, {
      'Content-Type': media[extension] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    response.end(content);
  } catch (error) {
    const code = error.status ?? (error.code === 'ENOENT' ? 404 : 500);
    json(response, code, { error: code === 500 ? '服务器暂时不可用。' : error.message });
  }
});

server.requestTimeout = 15000;
server.listen(port, host, () => {
  console.log(`谁是卧底联机服务已启动: http://${host}:${port}`);
});
