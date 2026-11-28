import { CATEGORIES, pickWordPair } from './words.mjs';

export class EngineError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(items, rand) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function randomSeed() {
  if (globalThis.crypto?.getRandomValues) {
    return globalThis.crypto.getRandomValues(new Uint32Array(1))[0];
  }
  return Math.floor(Math.random() * 0xffffffff) >>> 0;
}

export function defaultConfigForCount(count) {
  const n = Math.max(3, Math.min(12, Number(count) || 5));
  let undercoverCount = 1;
  let blankCount = 0;
  if (n >= 11) {
    undercoverCount = 3;
    blankCount = 1;
  } else if (n >= 9) {
    undercoverCount = 2;
    blankCount = 1;
  } else if (n >= 7) {
    undercoverCount = 2;
    blankCount = 0;
  }
  return {
    undercoverCount,
    blankCount,
    category: 'all',
    allowBlankGuess: true,
    customWords: null, // { civilian: string, undercover: string } | null
  };
}

export function normalizeConfig(input = {}, count = 5) {
  const base = defaultConfigForCount(count);
  const undercoverCount = input.undercoverCount === undefined
    ? base.undercoverCount
    : Math.max(0, Math.min(4, Math.floor(Number(input.undercoverCount) || 0)));
  const blankCount = input.blankCount === undefined
    ? base.blankCount
    : Math.max(0, Math.min(2, Math.floor(Number(input.blankCount) || 0)));
  const category = CATEGORIES[input.category] ? input.category : base.category;
  const allowBlankGuess = input.allowBlankGuess === undefined
    ? base.allowBlankGuess
    : Boolean(input.allowBlankGuess);

  let customWords = null;
  if (input.customWords && typeof input.customWords === 'object') {
    const c = String(input.customWords.civilian ?? '').trim().slice(0, 20);
    const u = String(input.customWords.undercover ?? '').trim().slice(0, 20);
    if (c && u) customWords = { civilian: c, undercover: u };
  }

  return { undercoverCount, blankCount, category, allowBlankGuess, customWords };
}

export function validateConfig(playerCount, rawConfig = {}) {
  if (playerCount < 3 || playerCount > 12) {
    return { error: '谁是卧底需要 3 至 12 名玩家。' };
  }
  const config = normalizeConfig(rawConfig, playerCount);
  const spyTotal = config.undercoverCount + config.blankCount;
  const civilianCount = playerCount - spyTotal;

  if (spyTotal < 1) {
    return { error: '至少需要配置 1 名卧底或白板。' };
  }
  if (civilianCount <= spyTotal) {
    return { error: '平民人数必须严格多于卧底与白板之和。' };
  }
  if (config.customWords && config.customWords.civilian === config.customWords.undercover) {
    return { error: '自定义平民词和卧底词不能完全相同。' };
  }
  return { config, civilianCount, spyTotal };
}

const byId = (game, id) => game.players.find(p => p.id === id);
const alivePlayers = game => game.players.filter(p => p.alive);

function checkWinCondition(game) {
  const alive = alivePlayers(game);
  const aliveUndercover = alive.filter(p => p.role === 'undercover');
  const aliveBlank = alive.filter(p => p.role === 'blank');
  const spiesLeft = aliveUndercover.length + aliveBlank.length;

  if (spiesLeft === 0) {
    return { winner: 'civilian', reason: '所有卧底与白板均已找出，平民阵营获得胜利！' };
  }

  // Standard Undercover survival threshold: <= 3 alive for 6+ player games, <= 2 alive for 3-5 player games
  const threshold = game.players.length >= 6 ? 3 : 2;
  if (alive.length <= threshold) {
    if (aliveUndercover.length > 0 && aliveBlank.length > 0) {
      return { winner: 'undercover', reason: `场上仅剩 ${alive.length} 人，卧底与白板潜伏成功，获得胜利！` };
    }
    if (aliveUndercover.length > 0) {
      return { winner: 'undercover', reason: `场上仅剩 ${alive.length} 人，卧底潜伏至最后，卧底阵营胜利！` };
    }
    return { winner: 'blank', reason: `场上仅剩 ${alive.length} 人，白板成功隐藏到最后，白板获胜！` };
  }

  return null;
}

function advanceOrEnd(game, prefixMsg) {
  const outcome = checkWinCondition(game);
  if (outcome) {
    game.phase = 'gameover';
    game.winner = outcome.winner;
    game.winReason = outcome.reason;
    game.vote = null;
    game.pendingBlankId = null;
    game.lastEvent = `${prefixMsg} ${outcome.reason}`;
    return;
  }

  game.round += 1;
  game.phase = 'describe';
  game.vote = null;
  game.pendingBlankId = null;
  game.clues = {};
  const alive = alivePlayers(game);
  const startPlayer = alive[(game.round - 1) % alive.length];
  game.startSpeakerId = startPlayer.id;
  game.lastEvent = `${prefixMsg} 进入第 ${game.round} 轮发言，建议从 ${startPlayer.seat}号 ${startPlayer.name} 开始描述。`;
}

function finalizeVote(game) {
  const v = game.vote;
  const counts = new Map();
  for (const id of v.candidates) counts.set(id, 0);
  for (const choice of Object.values(v.votes)) {
    if (counts.has(choice)) counts.set(choice, counts.get(choice) + 1);
  }

  let maxVotes = 0;
  for (const c of counts.values()) if (c > maxVotes) maxVotes = c;
  const topIds = maxVotes > 0
    ? [...counts.entries()].filter(([, c]) => c === maxVotes).map(([id]) => id)
    : [];

  game.voteHistory.push({
    round: game.round,
    pk: v.pk,
    candidates: [...v.candidates],
    votes: { ...v.votes },
    topIds,
    maxVotes,
  });

  if (topIds.length === 0) {
    advanceOrEnd(game, `第 ${game.round} 轮无人得票，本轮平安无事。`);
    return;
  }

  if (topIds.length > 1) {
    const names = topIds.map(id => {
      const p = byId(game, id);
      return `${p.seat}号 ${p.name}`;
    }).join('、');

    if (v.pk === 1) {
      game.vote = { pk: 2, candidates: topIds, votes: {} };
      game.lastEvent = `投票平票（${names} 各 ${maxVotes} 票），请平票玩家补充发言后进行 PK 投票！`;
      return;
    }

    advanceOrEnd(game, `PK 再次平票（${names}），本轮无人淘汰。`);
    return;
  }

  const out = byId(game, topIds[0]);
  out.alive = false;
  out.eliminatedRound = game.round;
  game.vote = null;

  // Blank last-stand guess!
  if (out.role === 'blank' && game.config.allowBlankGuess) {
    game.phase = 'blank_guess';
    game.pendingBlankId = out.id;
    game.lastEvent = `${out.seat}号 ${out.name} 以 ${maxVotes} 票被淘汰，他的身份竟然是「白板」！白板获得最后一次猜平民词反杀的机会！`;
    return;
  }

  const roleHint = out.role === 'blank' ? '（身份：白板）' : '（词语保密至本局结束）';
  advanceOrEnd(game, `${out.seat}号 ${out.name} 以 ${maxVotes} 票被淘汰出局${roleHint}。`);
}

function normalizeGuess(text) {
  return String(text ?? '').trim().toLowerCase().replace(/\s+/g, '');
}

export function createGame({
  players,
  config = {},
  mode = 'full',
  ownerId = null,
  usedPairIds = [],
  seed = randomSeed(),
}) {
  if (!['full', 'dealer'].includes(mode)) {
    throw new EngineError('无效的游戏模式。', 400);
  }
  const validated = validateConfig(players?.length ?? 0, config);
  if (validated.error) throw new EngineError(validated.error, 400);

  const rand = mulberry32(seed);
  const cfg = validated.config;

  const picked = cfg.customWords
    ? {
        pairId: null,
        category: 'custom',
        civilianWord: cfg.customWords.civilian,
        undercoverWord: cfg.customWords.undercover,
      }
    : pickWordPair({ category: cfg.category, usedIds: usedPairIds, rand });

  const roleDeck = [];
  for (let i = 0; i < validated.civilianCount; i++) roleDeck.push('civilian');
  for (let i = 0; i < cfg.undercoverCount; i++) roleDeck.push('undercover');
  for (let i = 0; i < cfg.blankCount; i++) roleDeck.push('blank');
  const shuffledRoles = shuffle(roleDeck, rand);

  const gamePlayers = players.map((p, idx) => {
    const role = shuffledRoles[idx];
    const word = role === 'civilian'
      ? picked.civilianWord
      : role === 'undercover'
        ? picked.undercoverWord
        : null;
    return {
      id: p.id,
      name: p.name,
      seat: idx + 1,
      role, // 'civilian' | 'undercover' | 'blank'
      word,
      alive: true,
      eliminatedRound: null,
    };
  });

  const startIdx = Math.floor(rand() * gamePlayers.length);
  const startSpeaker = gamePlayers[startIdx];

  return {
    mode,
    startedAt: Date.now(),
    ownerId: ownerId || gamePlayers[0].id,
    config: cfg,
    pairId: picked.pairId,
    category: picked.category,
    civilianWord: picked.civilianWord,
    undercoverWord: picked.undercoverWord,
    players: gamePlayers,
    round: 1,
    phase: mode === 'dealer' ? 'dealer' : 'describe',
    // phases: 'describe' | 'vote' | 'blank_guess' | 'dealer' | 'gameover'
    startSpeakerId: startSpeaker.id,
    clues: {}, // Record<playerId, string> for current round
    clueHistory: [], // Array<{ round, clues: Array<{ playerId, text }> }>
    vote: null, // { pk: 1|2, candidates: string[], votes: Record<voterId, targetId> }
    voteHistory: [],
    pendingBlankId: null,
    blankGuess: null, // { playerId, guess, hit }
    winner: null, // 'civilian' | 'undercover' | 'blank' | null
    winReason: null,
    lastEvent: mode === 'dealer'
      ? `词语已分发！建议从 ${startSpeaker.seat}号 ${startSpeaker.name} 开始轮流描述。`
      : `词语已分发！第 1 轮建议从 ${startSpeaker.seat}号 ${startSpeaker.name} 开始描述，切勿直接说出词语中的字。`,
  };
}

export function applyAction(prevGame, actorId, action) {
  if (!prevGame) throw new EngineError('当前没有进行中的对局。', 409);
  if (prevGame.phase === 'gameover') throw new EngineError('本局游戏已经结束。', 409);
  if (!action || typeof action.type !== 'string') throw new EngineError('无效的操作。', 400);

  const actor = byId(prevGame, actorId);
  if (!actor) throw new EngineError('你不是本局参与者。', 403);

  const game = structuredClone(prevGame);
  const me = byId(game, actorId);

  switch (action.type) {
    case 'SUBMIT_CLUE': {
      if (game.phase !== 'describe') throw new EngineError('当前不是发言描述阶段。', 409);
      if (!me.alive) throw new EngineError('已淘汰的玩家不能提交描述。', 403);
      const text = String(action.text ?? '').trim();
      if (!text || [...text].length > 60) {
        throw new EngineError('请输入 1–60 个字符的描述线索。', 400);
      }
      game.clues[me.id] = text;
      return game;
    }

    case 'START_VOTE': {
      if (game.phase !== 'describe') throw new EngineError('当前不是发言阶段。', 409);
      if (game.ownerId !== me.id) throw new EngineError('只有房主可以开启本轮投票。', 403);
      const entries = Object.entries(game.clues).map(([playerId, text]) => ({ playerId, text }));
      if (entries.length > 0) {
        game.clueHistory.push({ round: game.round, clues: entries });
      }
      game.phase = 'vote';
      game.vote = {
        pk: 1,
        candidates: alivePlayers(game).map(p => p.id),
        votes: {},
      };
      game.lastEvent = `第 ${game.round} 轮投票开始！请所有存活玩家选出你认为最像卧底的人。`;
      return game;
    }

    case 'VOTE': {
      if (game.phase !== 'vote' || !game.vote) throw new EngineError('当前不是投票阶段。', 409);
      if (!me.alive) throw new EngineError('已淘汰玩家不能参与投票。', 403);
      if (Object.hasOwn(game.vote.votes, me.id)) throw new EngineError('你本轮已经投过票了。', 409);
      const targetId = action.targetId;
      if (!game.vote.candidates.includes(targetId)) {
        throw new EngineError('所选玩家不在本轮候选人中。', 400);
      }
      if (targetId === me.id && game.vote.candidates.length > 1) {
        throw new EngineError('不能投票给自己。', 400);
      }
      game.vote.votes[me.id] = targetId;

      const alive = alivePlayers(game);
      if (Object.keys(game.vote.votes).length >= alive.length) {
        finalizeVote(game);
      }
      return game;
    }

    case 'FORCE_FINISH_VOTE': {
      if (game.phase !== 'vote' || !game.vote) throw new EngineError('当前不是投票阶段。', 409);
      if (game.ownerId !== me.id) throw new EngineError('只有房主可以提前结算投票。', 403);
      finalizeVote(game);
      return game;
    }

    case 'BLANK_GUESS': {
      if (game.phase !== 'blank_guess' || game.pendingBlankId !== me.id) {
        throw new EngineError('当前不是你的白板猜词阶段。', 409);
      }
      const guess = String(action.guess ?? '').trim();
      if (!guess || [...guess].length > 30) {
        throw new EngineError('请输入你猜测的平民词。', 400);
      }
      const hit = normalizeGuess(guess) === normalizeGuess(game.civilianWord);
      game.blankGuess = { playerId: me.id, guess, hit };
      if (hit) {
        game.phase = 'gameover';
        game.winner = 'blank';
        game.winReason = `白板 ${me.seat}号 ${me.name} 精准猜中平民词「${game.civilianWord}」，绝境反杀独赢！`;
        game.lastEvent = game.winReason;
        game.pendingBlankId = null;
        return game;
      }
      advanceOrEnd(game, `白板 ${me.seat}号 ${me.name} 猜词「${guess}」未能命中，遗憾出局。`);
      return game;
    }

    case 'BLANK_SKIP_GUESS': {
      if (game.phase !== 'blank_guess' || game.pendingBlankId !== me.id) {
        throw new EngineError('当前不是你的白板猜词阶段。', 409);
      }
      game.blankGuess = { playerId: me.id, guess: '', hit: false };
      advanceOrEnd(game, `白板 ${me.seat}号 ${me.name} 放弃猜词，正式淘汰。`);
      return game;
    }

    // --- Dealer Mode ---
    case 'DEALER_TOGGLE_ALIVE': {
      if (game.mode !== 'dealer' || game.phase !== 'dealer') {
        throw new EngineError('当前不是面杀发牌助手桌面。', 409);
      }
      if (game.ownerId !== me.id) throw new EngineError('只有房主可以标记玩家淘汰状态。', 403);
      const target = byId(game, action.targetId);
      if (!target) throw new EngineError('未找到该玩家。', 404);
      target.alive = !target.alive;
      target.eliminatedRound = target.alive ? null : game.round;
      game.lastEvent = target.alive
        ? `房主已将 ${target.seat}号 ${target.name} 恢复为存活状态。`
        : `房主已标记 ${target.seat}号 ${target.name} 出局。`;
      return game;
    }

    case 'DEALER_REVEAL': {
      if (game.mode !== 'dealer') throw new EngineError('仅面杀发牌模式支持一键揭晓。', 409);
      if (game.ownerId !== me.id) throw new EngineError('只有房主可以揭晓本局词语和身份。', 403);
      game.phase = 'gameover';
      game.winner = null;
      game.winReason = `本局已揭晓：平民词「${game.civilianWord}」，卧底词「${game.undercoverWord}」。`;
      game.lastEvent = game.winReason;
      return game;
    }

    default:
      throw new EngineError('不支持的操作类型。', 400);
  }
}

/**
 * Strictly redacted per-player view.
 * CRITICAL RULE OF UNDERCOVER:
 * - Civilian and Undercover players ONLY receive their assigned word, NOT whether they are civilian or undercover!
 * - Blank players receive isBlank: true and word: null.
 * - Full words & all roles are revealed ONLY when phase === 'gameover'.
 */
export function viewForPlayer(game, viewerId) {
  if (!game) return null;
  const viewer = byId(game, viewerId);
  if (!viewer) return null;

  const revealed = game.phase === 'gameover';
  const players = game.players.map(p => {
    const showBlankOut = !p.alive && p.role === 'blank';
    return {
      id: p.id,
      name: p.name,
      seat: p.seat,
      alive: p.alive,
      eliminatedRound: p.eliminatedRound,
      role: revealed || showBlankOut ? p.role : null,
      word: revealed ? p.word : null,
    };
  });

  const voteView = game.vote
    ? {
        pk: game.vote.pk,
        candidates: game.vote.candidates,
        votedIds: Object.keys(game.vote.votes),
        eligibleCount: alivePlayers(game).length,
        canVote: viewer.alive,
        yourVote: Object.hasOwn(game.vote.votes, viewerId) ? game.vote.votes[viewerId] : null,
      }
    : null;

  return {
    mode: game.mode,
    ownerId: game.ownerId,
    config: {
      undercoverCount: game.config.undercoverCount,
      blankCount: game.config.blankCount,
      category: game.category,
      allowBlankGuess: game.config.allowBlankGuess,
      isCustomWords: game.category === 'custom',
    },
    round: game.round,
    phase: game.phase,
    startSpeakerId: game.startSpeakerId,
    players,
    self: {
      id: viewer.id,
      name: viewer.name,
      seat: viewer.seat,
      alive: viewer.alive,
      isBlank: viewer.role === 'blank',
      word: viewer.word,
      role: revealed || viewer.role === 'blank' ? viewer.role : null,
    },
    clues: game.clues,
    clueHistory: game.clueHistory,
    vote: voteView,
    voteHistory: game.voteHistory,
    blankGuessPending: game.phase === 'blank_guess'
      ? { playerId: game.pendingBlankId, isYou: game.pendingBlankId === viewerId }
      : null,
    blankGuess: game.blankGuess,
    // Revealed words only at gameover
    civilianWord: revealed ? game.civilianWord : null,
    undercoverWord: revealed ? game.undercoverWord : null,
    winner: game.winner,
    winReason: game.winReason,
    lastEvent: game.lastEvent,
    isGameOver: revealed,
  };
}
