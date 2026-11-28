import { DurableObject } from 'cloudflare:workers';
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
import { applyStatsEvent, buildStatsReport, hashVisitor } from './stats-service.mjs';

const STATS_DO_NAME = '__STATS__';

function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function errorResponse(error) {
  if (!(error instanceof RequestError)) {
    console.error('Undercover room service failed', error?.name || error);
    return json({ error: '联机服务暂时不可用。' }, 500);
  }
  return json({ error: error.message }, error.status);
}

function allowedOriginsFor(env) {
  const list = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const primary = new URL(env.GAME_URL).origin;
  if (!list.includes(primary)) list.unshift(primary);
  return list;
}

function publicGameUrl(env, origin) {
  if (origin && allowedOriginsFor(env).includes(origin)) {
    return new URL(new URL(env.GAME_URL).pathname, origin).href;
  }
  return env.GAME_URL;
}

async function computeVisitorHash(headers) {
  const raw = headers.get('X-Visitor-Id') || headers.get('CF-Connecting-IP') || '';
  return hashVisitor(raw);
}

export class Room extends DurableObject {
  async handleStatsRequest(request, url) {
    const { method, headers } = request;
    if (method === 'GET' && url.pathname === '/api/stats') {
      const days = Number(url.searchParams.get('days') || 30);
      const store = await this.ctx.storage.get('stats');
      return json(buildStatsReport(store, { days }), 200);
    }
    if (method === 'POST' && url.pathname === '/internal/stats/record') {
      const data = await readJson(headers.get('Content-Type'), request.body);
      const events = Array.isArray(data.events) ? data.events : [];
      await this.ctx.blockConcurrencyWhile(async () => {
        let store = await this.ctx.storage.get('stats');
        for (const ev of events) store = applyStatsEvent(store, ev);
        await this.ctx.storage.put('stats', store);
      });
      return json({ ok: true }, 200);
    }
    if (method === 'POST' && url.pathname === '/api/stats/offline') {
      const data = await readJson(headers.get('Content-Type'), request.body);
      const visitorHash = await computeVisitorHash(headers);
      await this.ctx.blockConcurrencyWhile(async () => {
        const prev = await this.ctx.storage.get('stats');
        const next = applyStatsEvent(prev, {
          type: 'offline_game_started',
          playerCount: data.playerCount,
          visitorHash,
        });
        await this.ctx.storage.put('stats', next);
      });
      return json({ ok: true }, 200);
    }
    return json({ error: '请求方式无效。' }, 405);
  }

  forwardStats(events) {
    if (!events || events.length === 0) return;
    const req = new Request('https://internal/internal/stats/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events }),
    });
    this.ctx.waitUntil(
      this.env.ROOMS.getByName(STATS_DO_NAME).fetch(req).catch(() => {}),
    );
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/stats') || url.pathname === '/internal/stats/record') {
      try {
        return await this.handleStatsRequest(request, url);
      } catch (error) {
        return errorResponse(error);
      }
    }

    const match = roomRoute.exec(url.pathname);
    if (!match) return json({ error: '没有找到这个房间。' }, 404);
    const id = normalizeRoomCode(match[1]);
    const endpoint = match[2];
    const { method, headers } = request;
    try {
      const data = method === 'POST' ? await readJson(headers.get('Content-Type'), request.body) : null;
      const visitorHash = method === 'POST' ? await computeVisitorHash(headers) : '';
      return await this.ctx.blockConcurrencyWhile(async () => {
        const storage = this.ctx.storage;
        const room = await storage.get('room');
        const publicOrigin = publicGameUrl(this.env, headers.get('Origin'));
        let result;
        let updatedRoom = room;
        try {
          if (method === 'POST' && !endpoint) {
            if (room && Date.now() - room.touched < roomLifetime) {
              return json({ error: '房间码冲突，请重试创建房间。' }, 409);
            }
            const created = createRoom(id, data, publicOrigin, visitorHash);
            updatedRoom = created.room;
            result = { status: 201, body: created.body, statsEvents: created.statsEvents };
          } else {
            result = roomRequest(room, {
              method,
              endpoint,
              data,
              authorization: headers.get('Authorization'),
              since: url.searchParams.get('since'),
              publicOrigin,
              visitorHash,
            });
          }
        } catch (error) {
          return errorResponse(error);
        }
        if (method === 'POST') {
          if (!updatedRoom || updatedRoom.members.length === 0) {
            await storage.delete('room');
          } else {
            await Promise.all([
              storage.put('room', updatedRoom),
              storage.setAlarm(updatedRoom.touched + roomLifetime),
            ]);
          }
          if (result.statsEvents?.length) this.forwardStats(result.statsEvents);
        }
        return json(result.body, result.status);
      });
    } catch (error) {
      return errorResponse(error);
    }
  }

  async alarm() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.ctx.storage;
      const room = await storage.get('room');
      if (!room) return;
      const expires = room.touched + roomLifetime;
      if (expires > Date.now()) await storage.setAlarm(expires);
      else await storage.delete('room');
    });
  }
}

async function route(request, url, env) {
  const { method } = request;
  if (method === 'GET' && url.pathname === '/') {
    return Response.redirect(env.GAME_URL, 302);
  }
  if (method === 'GET' && url.pathname === '/stats') {
    const target = new URL(env.GAME_URL);
    target.searchParams.set('stats', '1');
    return Response.redirect(target.href, 302);
  }
  if (method === 'GET' && url.pathname === '/api/health') {
    return json({ online: true, publicOrigin: publicGameUrl(env, request.headers.get('Origin')) });
  }
  if (
    (method === 'GET' && url.pathname === '/api/stats') ||
    (method === 'POST' && url.pathname === '/api/stats/offline')
  ) {
    return env.ROOMS.getByName(STATS_DO_NAME).fetch(request);
  }
  if (method === 'POST' && url.pathname === '/api/rooms') {
    const address = request.headers.get('CF-Connecting-IP');
    if (address && env.ROOM_CREATION_LIMIT) {
      if (!(await env.ROOM_CREATION_LIMIT.limit({ key: address })).success) {
        return json({ error: '创建房间太频繁，请稍后再试。' }, 429);
      }
    }
    const id = newRoomId();
    url.pathname += '/' + id;
    return env.ROOMS.getByName(id).fetch(new Request(url, request));
  }
  const match = roomRoute.exec(url.pathname);
  if (!match) return json({ error: '没有找到这个页面。' }, 404);
  const id = normalizeRoomCode(match[1]);
  const endpoint = match[2];
  if ((method === 'GET' && !endpoint) || (method === 'POST' && endpoint)) {
    return env.ROOMS.getByName(id).fetch(request);
  }
  return json({ error: '请求方式无效。' }, 405);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const allowedOrigins = allowedOriginsFor(env);
    if (origin && !allowedOrigins.includes(origin)) {
      return json({ error: '请从游戏页面打开联机。' }, 403);
    }
    let response;
    try {
      response = request.method === 'OPTIONS'
        ? new Response(null, { status: 204 })
        : await route(request, url, env);
    } catch (error) {
      response = errorResponse(error);
    }
    const headers = new Headers(response.headers);
    headers.set('Vary', 'Origin');
    if (origin) headers.set('Access-Control-Allow-Origin', origin);
    if (request.method === 'OPTIONS') {
      headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Visitor-Id');
      headers.set('Access-Control-Max-Age', '3600');
    }
    return new Response(response.body, { status: response.status, headers });
  },
};
