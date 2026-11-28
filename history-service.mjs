import { beijingDateKey } from './stats-service.mjs';

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const ROLE_LABELS = { civilian: '平民', undercover: '卧底', blank: '白板' };

export function beijingTimeText(timestamp = Date.now()) {
  const d = new Date(timestamp + BEIJING_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

export function buildMatchRecord(room, finishedAt = Date.now()) {
  const g = room?.game;
  if (!g || g.phase !== 'gameover') return null;

  const id = `uc_${finishedAt.toString(36)}_${room.id.toLowerCase()}`;
  const startedAt = g.startedAt || null;
  const durationSec = startedAt ? Math.max(1, Math.round((finishedAt - startedAt) / 1000)) : null;

  const players = g.players.map(p => ({
    id: p.id,
    seat: p.seat,
    name: p.name,
    role: p.role,
    roleName: ROLE_LABELS[p.role] || p.role,
    word: p.word,
    alive: p.alive,
    eliminatedRound: p.eliminatedRound,
  }));

  return {
    id,
    gameType: 'undercover',
    roomId: room.id,
    mode: g.mode,
    date: beijingDateKey(finishedAt),
    timeText: beijingTimeText(finishedAt),
    startedAt,
    finishedAt,
    durationSec,
    playerCount: players.length,
    rounds: g.round,
    category: g.category,
    civilianWord: g.civilianWord,
    undercoverWord: g.undercoverWord,
    winner: g.winner, // 'civilian' | 'undercover' | 'blank' | null
    winReason: g.winReason,
    players,
    clueHistory: g.clueHistory,
    voteHistory: g.voteHistory,
    blankGuess: g.blankGuess,
  };
}

export function matchSummaryItem(record) {
  return {
    id: record.id,
    roomId: record.roomId,
    mode: record.mode,
    date: record.date,
    timeText: record.timeText,
    durationSec: record.durationSec,
    playerCount: record.playerCount,
    rounds: record.rounds,
    civilianWord: record.civilianWord,
    undercoverWord: record.undercoverWord,
    winner: record.winner,
    winReason: record.winReason,
    players: record.players.map(({ seat, name, role, roleName, alive }) => ({
      seat,
      name,
      role,
      roleName,
      alive,
    })),
  };
}

export function ensureHistoryTable(sql) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      finished_at INTEGER NOT NULL,
      date TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_matches_finished_at ON matches (finished_at DESC);
  `);
}

export function saveMatchSqlite(sql, record) {
  ensureHistoryTable(sql);
  sql.exec(
    `INSERT OR REPLACE INTO matches (id, finished_at, date, summary, payload) VALUES (?, ?, ?, ?, ?)`,
    record.id,
    record.finishedAt,
    record.date,
    JSON.stringify(matchSummaryItem(record)),
    JSON.stringify(record),
  );
}

export function listMatchesSqlite(sql, { limit = 30, offset = 0 } = {}) {
  ensureHistoryTable(sql);
  const lim = Math.max(1, Math.min(100, Number(limit) || 30));
  const off = Math.max(0, Number(offset) || 0);
  const totalRow = [...sql.exec(`SELECT COUNT(*) AS cnt FROM matches`)][0];
  const rows = [...sql.exec(
    `SELECT summary FROM matches ORDER BY finished_at DESC LIMIT ? OFFSET ?`,
    lim,
    off,
  )];
  return {
    total: Number(totalRow?.cnt ?? 0),
    matches: rows.map(r => JSON.parse(r.summary)),
  };
}

export function getMatchSqlite(sql, id) {
  ensureHistoryTable(sql);
  const rows = [...sql.exec(`SELECT payload FROM matches WHERE id = ?`, id)];
  if (!rows.length) return null;
  return JSON.parse(rows[0].payload);
}
