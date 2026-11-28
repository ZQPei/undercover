import {
  EngineError,
  applyAction,
  createGame,
  defaultConfigForCount,
  normalizeConfig,
  validateConfig,
  viewForPlayer,
} from './dist/engine/game.mjs';
import { buildMatchRecord } from './history-service.mjs';

export const roomLifetime = 24 * 60 * 60 * 1000;
const ROOM_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const roomCodePattern = /^[A-HJ-NP-Z2-9]{6}$/;
export const roomRoute = /^\/api\/rooms\/([A-Za-z0-9]{6})(?:\/(join|config|reorder|kick|leave|start|action|reset))?$/;

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

function randomToken(length = 24) {
  return btoa(String.fromCharCode(...randomBytes(length)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

export function newRoomId() {
  const bytes = randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i++) code += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  return code;
}

export function normalizeRoomCode(raw) {
  return String(raw ?? '').trim().toUpperCase();
}

export async function readJson(contentType, stream) {
  if (!contentType?.startsWith('application/json')) {
    throw new RequestError(415, '请求格式无效。');
  }
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  if (!stream) throw new RequestError(400, '请求格式无效。');
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > 8192) throw new RequestError(413, '请求过大。');
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new RequestError(400, '请求格式无效。');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new RequestError(400, '请求格式无效。');
  }
  return data;
}

function getOwnerId(room) {
  if (room.ownerId && room.members.some(m => m.id === room.ownerId)) return room.ownerId;
  return room.members[0]?.id ?? null;
}

function seatMember(room, data, visitorHash = '') {
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name || [...name].length > 16 || /[\p{C}]/u.test(name)) {
    throw new RequestError(400, '请填写 1–16 个字符的昵称。');
  }
  if (room.members.some(m => m.name === name)) {
    throw new RequestError(409, '这个昵称房间里已有人使用。');
  }
  const id = 'p' + (room.nextMemberSeq++);
  const player = { id, name, token: randomToken(24), visitorHash: visitorHash || '' };
  room.members.push(player);
  if (!room.customConfig) {
    room.config = defaultConfigForCount(room.members.length);
  }
  room.revision += 1;
  room.touched = Date.now();
  return player;
}

function buildView(room, player, publicOrigin) {
  const targetCount = Math.max(3, Math.min(12, room.members.length));
  const preview = validateConfig(targetCount, room.config);
  const ownerId = getOwnerId(room);
  const isOwner = ownerId === player.id;

  // Hide custom words from non-owners in lobby so they can't peek before start
  const safeConfig = {
    ...room.config,
    hasCustomWords: Boolean(room.config.customWords),
    customWords: isOwner ? room.config.customWords : null,
  };

  return {
    id: room.id,
    owner: ownerId,
    you: player.id,
    mode: room.mode,
    config: safeConfig,
    customConfig: Boolean(room.customConfig),
    configValid: !preview.error,
    configError: preview.error || null,
    members: room.members.map(({ id, name }, index) => ({ id, name, seat: index + 1 })),
    revision: room.revision,
    publicOrigin,
    state: room.game ? viewForPlayer(room.game, player.id) : null,
  };
}

export function createRoom(id, data, publicOrigin, visitorHash = '') {
  const mode = data?.mode === 'dealer' ? 'dealer' : 'full';
  const room = {
    id,
    members: [],
    ownerId: null,
    nextMemberSeq: 1,
    mode,
    config: defaultConfigForCount(5),
    customConfig: false,
    usedPairIds: [],
    revision: 0,
    game: null,
    touched: Date.now(),
  };
  const member = seatMember(room, data, visitorHash);
  room.ownerId = member.id;
  return {
    room,
    body: { token: member.token, room: buildView(room, member, publicOrigin) },
    statsEvents: [{ type: 'room_created', visitorHash }],
  };
}

export function roomRequest(room, { method, endpoint, data, authorization, since, publicOrigin, visitorHash = '' }) {
  if (!room || Date.now() - room.touched >= roomLifetime) {
    throw new RequestError(404, '房间不存在或已过期。');
  }

  if (method === 'POST' && endpoint === 'join') {
    if (authorization) {
      const existing = room.members.find(entry => authorization === 'Bearer ' + entry.token);
      if (existing) {
        return { status: 200, body: { token: existing.token, room: buildView(room, existing, publicOrigin) } };
      }
    }
    if (room.game) throw new RequestError(409, '对局已经开始，无法加入新玩家。');
    if (room.members.length >= 12) throw new RequestError(409, '房间已满（最多 12 人）。');
    const member = seatMember(room, data, visitorHash);
    return {
      status: 201,
      body: { token: member.token, room: buildView(room, member, publicOrigin) },
      statsEvents: [{ type: 'room_joined', visitorHash }],
    };
  }

  const member = room.members.find(entry => authorization === 'Bearer ' + entry.token);
  if (!member) throw new RequestError(401, '此设备尚未加入房间，请重新输入昵称加入。');

  if (method === 'GET' && !endpoint) {
    const unchanged = since === String(room.revision);
    return {
      status: 200,
      body: unchanged ? { revision: room.revision } : { room: buildView(room, member, publicOrigin) },
    };
  }

  if (method !== 'POST') throw new RequestError(405, '请求方式无效。');

  const isOwner = getOwnerId(room) === member.id;

  if (endpoint === 'leave') {
    if (room.game) throw new RequestError(409, '对局进行中无法退出房间。');
    room.members = room.members.filter(entry => entry.id !== member.id);
    if (room.ownerId === member.id) room.ownerId = room.members[0]?.id ?? null;
    if (!room.customConfig && room.members.length > 0) {
      room.config = defaultConfigForCount(room.members.length);
    }
    room.revision += 1;
    room.touched = Date.now();
    return { status: 200, body: { left: true } };
  }

  const statsEvents = [];
  let matchRecord = null;

  if (endpoint === 'config') {
    if (!isOwner) throw new RequestError(403, '只有房主可以修改房间配置。');
    if (room.game) throw new RequestError(409, '对局已开始，无法修改配置。');
    if (data.mode !== undefined) {
      if (!['full', 'dealer'].includes(data.mode)) throw new RequestError(400, '无效的游戏模式。');
      room.mode = data.mode;
    }
    if (data.useRecommended) {
      room.customConfig = false;
      room.config = defaultConfigForCount(room.members.length);
    } else if (data.config && typeof data.config === 'object') {
      room.customConfig = true;
      room.config = normalizeConfig({ ...room.config, ...data.config }, room.members.length);
    }
  } else if (endpoint === 'reorder') {
    if (!isOwner) throw new RequestError(403, '只有房主可以调整座位顺序。');
    if (room.game) throw new RequestError(409, '对局已开始，无法调整座位。');
    const idx = room.members.findIndex(m => m.id === data.memberId);
    const delta = data.direction === 'up' ? -1 : data.direction === 'down' ? 1 : 0;
    if (idx < 0 || !delta) throw new RequestError(400, '无效的座位调整请求。');
    const target = idx + delta;
    if (target < 0 || target >= room.members.length) {
      return { status: 200, body: { room: buildView(room, member, publicOrigin) } };
    }
    room.ownerId = getOwnerId(room);
    [room.members[idx], room.members[target]] = [room.members[target], room.members[idx]];
  } else if (endpoint === 'kick') {
    if (!isOwner) throw new RequestError(403, '只有房主可以移除玩家。');
    if (room.game) throw new RequestError(409, '对局已开始，无法移除玩家。');
    if (data.memberId === member.id) throw new RequestError(400, '不能移除自己。');
    const before = room.members.length;
    room.members = room.members.filter(m => m.id !== data.memberId);
    if (room.members.length === before) throw new RequestError(404, '未找到该玩家。');
    if (!room.customConfig) room.config = defaultConfigForCount(room.members.length);
  } else if (endpoint === 'start') {
    if (!isOwner) throw new RequestError(403, '只有房主可以开始游戏。');
    if (room.game) throw new RequestError(409, '对局已经开始。');
    if (room.members.length < 3 || room.members.length > 12) {
      throw new RequestError(409, '谁是卧底需要 3 至 12 名玩家到齐后才能开局。');
    }
    try {
      room.game = createGame({
        players: room.members.map(({ id, name }) => ({ id, name })),
        config: room.config,
        mode: room.mode,
        ownerId: getOwnerId(room),
        usedPairIds: room.usedPairIds,
      });
      if (room.game.pairId) {
        room.usedPairIds.push(room.game.pairId);
        if (room.usedPairIds.length > 80) room.usedPairIds.shift();
      }
      // Clear custom words after dealing so next round picks fresh words automatically unless re-entered
      if (room.config.customWords) {
        room.config = { ...room.config, customWords: null };
      }
      statsEvents.push({
        type: 'game_started',
        mode: room.mode,
        playerCount: room.members.length,
        visitorHashes: room.members.map(m => m.visitorHash).filter(Boolean),
      });
    } catch (error) {
      if (error instanceof EngineError) throw new RequestError(error.status, error.message);
      throw error;
    }
  } else if (endpoint === 'action') {
    if (!room.game) throw new RequestError(409, '当前没有进行中的对局。');
    const wasGameOver = room.game.phase === 'gameover';
    try {
      room.game = applyAction(room.game, member.id, data.action);
      if (!wasGameOver && room.game.phase === 'gameover') {
        statsEvents.push({ type: 'game_finished', winner: room.game.winner });
        matchRecord = buildMatchRecord(room);
      }
    } catch (error) {
      if (error instanceof EngineError) throw new RequestError(error.status, error.message);
      throw error;
    }
  } else if (endpoint === 'reset') {
    if (!isOwner) throw new RequestError(403, '只有房主可以返回大厅开启新一局。');
    room.game = null;
  } else {
    throw new RequestError(405, '请求方式无效。');
  }

  room.revision += 1;
  room.touched = Date.now();
  return { status: 200, body: { room: buildView(room, member, publicOrigin) }, statsEvents, matchRecord };
}
