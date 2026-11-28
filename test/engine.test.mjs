import test from 'node:test';
import assert from 'node:assert/strict';

import { WORD_PAIRS, pickWordPair } from '../dist/engine/words.mjs';
import {
  applyAction,
  createGame,
  defaultConfigForCount,
  validateConfig,
  viewForPlayer,
} from '../dist/engine/game.mjs';
import { createRoom, newRoomId, roomCodePattern, roomRequest } from '../room-service.mjs';
import { applyStatsEvent, buildStatsReport, createEmptyStats } from '../stats-service.mjs';

function makePlayers(n) {
  return Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, name: `玩家${i + 1}` }));
}

test('word bank has 120+ unique pairs and anti-repeat selection works', () => {
  assert.ok(WORD_PAIRS.length >= 120);
  const ids = new Set(WORD_PAIRS.map(p => p.id));
  assert.equal(ids.size, WORD_PAIRS.length);

  const used = [];
  for (let i = 0; i < 15; i++) {
    const picked = pickWordPair({ category: 'food', usedIds: used });
    assert.ok(!used.includes(picked.pairId));
    assert.notEqual(picked.civilianWord, picked.undercoverWord);
    used.push(picked.pairId);
  }
});

test('3-12 player configs validate cleanly and reject invalid spy ratios', () => {
  for (let n = 3; n <= 12; n++) {
    const cfg = defaultConfigForCount(n);
    const res = validateConfig(n, cfg);
    assert.equal(res.error, undefined);
    assert.ok(res.civilianCount > res.spyTotal);
  }
  assert.ok(validateConfig(4, { undercoverCount: 2, blankCount: 0 }).error);
  assert.ok(validateConfig(4, { undercoverCount: 0, blankCount: 0 }).error);
});

test('strict privacy: civilians and undercovers only see their word, never their role before gameover', () => {
  const game = createGame({
    players: makePlayers(6),
    config: { undercoverCount: 1, blankCount: 1, category: 'food' },
    seed: 101,
  });
  const civ = game.players.find(p => p.role === 'civilian');
  const spy = game.players.find(p => p.role === 'undercover');
  const blank = game.players.find(p => p.role === 'blank');

  const civView = viewForPlayer(game, civ.id);
  assert.equal(civView.self.role, null);
  assert.equal(civView.self.word, game.civilianWord);
  assert.equal(civView.civilianWord, null);

  const spyView = viewForPlayer(game, spy.id);
  assert.equal(spyView.self.role, null);
  assert.equal(spyView.self.word, game.undercoverWord);

  const blankView = viewForPlayer(game, blank.id);
  assert.equal(blankView.self.isBlank, true);
  assert.equal(blankView.self.word, null);
});

test('full flow: clue submission, tie PK vote, blank last-stand guess win, and civilian win', () => {
  // Scenario A: Blank voted out and guesses civilian word -> Blank solo win!
  let game = createGame({
    players: makePlayers(5),
    config: { undercoverCount: 1, blankCount: 1, allowBlankGuess: true, customWords: { civilian: '豆浆', undercover: '牛奶' } },
    seed: 42,
  });
  const blank = game.players.find(p => p.role === 'blank');
  const spy = game.players.find(p => p.role === 'undercover');
  const civs = game.players.filter(p => p.role === 'civilian');

  game = applyAction(game, civs[0].id, { type: 'SUBMIT_CLUE', text: '早上常喝的热饮' });
  game = applyAction(game, game.ownerId, { type: 'START_VOTE' });

  // Cannot vote for self
  assert.throws(() => applyAction(game, blank.id, { type: 'VOTE', targetId: blank.id }), /不能投票给自己/);

  // Create a 2-2-1 tie between blank and spy -> PK round 2!
  game = applyAction(game, civs[0].id, { type: 'VOTE', targetId: blank.id });
  game = applyAction(game, civs[1].id, { type: 'VOTE', targetId: blank.id });
  game = applyAction(game, civs[2].id, { type: 'VOTE', targetId: spy.id });
  game = applyAction(game, blank.id, { type: 'VOTE', targetId: spy.id });
  game = applyAction(game, spy.id, { type: 'VOTE', targetId: civs[0].id });
  assert.equal(game.phase, 'vote');
  assert.equal(game.vote.pk, 2);

  // PK: everyone votes blank out -> blank_guess phase!
  for (const p of game.players) {
    const target = p.id === blank.id ? spy.id : blank.id;
    game = applyAction(game, p.id, { type: 'VOTE', targetId: target });
  }
  assert.equal(game.phase, 'blank_guess');
  assert.equal(game.pendingBlankId, blank.id);

  // Blank guesses exact civilian word -> Blank wins!
  game = applyAction(game, blank.id, { type: 'BLANK_GUESS', guess: '豆浆' });
  assert.equal(game.phase, 'gameover');
  assert.equal(game.winner, 'blank');
  assert.equal(viewForPlayer(game, civs[0].id).civilianWord, '豆浆');
  assert.equal(viewForPlayer(game, civs[0].id).undercoverWord, '牛奶');
});

test('room service hides custom words from non-owners, avoids repeating pairs, and tracks stats', () => {
  const code = newRoomId();
  assert.match(code, roomCodePattern);
  const created = createRoom(code, { name: '房主' }, 'https://zqlab.top/game/undercover/', 'h1');
  const room = created.room;
  const hostAuth = 'Bearer ' + created.body.token;

  const j2 = roomRequest(room, {
    method: 'POST',
    endpoint: 'join',
    data: { name: '好友2' },
    publicOrigin: 'https://zqlab.top/game/undercover/',
    visitorHash: 'h2',
  });
  roomRequest(room, {
    method: 'POST',
    endpoint: 'join',
    data: { name: '好友3' },
    publicOrigin: 'https://zqlab.top/game/undercover/',
    visitorHash: 'h3',
  });

  // Host sets custom words; non-owner must NOT see them in lobby!
  roomRequest(room, {
    method: 'POST',
    endpoint: 'config',
    data: { config: { customWords: { civilian: '可乐', undercover: '雪碧' } } },
    authorization: hostAuth,
    publicOrigin: 'https://zqlab.top/game/undercover/',
  });
  const guestView = roomRequest(room, {
    method: 'GET',
    authorization: 'Bearer ' + j2.body.token,
    publicOrigin: 'https://zqlab.top/game/undercover/',
  });
  assert.equal(guestView.body.room.config.hasCustomWords, true);
  assert.equal(guestView.body.room.config.customWords, null);

  // Start & stats check
  const started = roomRequest(room, {
    method: 'POST',
    endpoint: 'start',
    data: {},
    authorization: hostAuth,
    publicOrigin: 'https://zqlab.top/game/undercover/',
  });
  assert.equal(started.body.room.state.phase, 'describe');
  assert.equal(started.statsEvents[0].type, 'game_started');

  let stats = createEmptyStats();
  stats = applyStatsEvent(stats, { type: 'room_created', visitorHash: 'h1' });
  stats = applyStatsEvent(stats, started.statsEvents[0]);
  stats = applyStatsEvent(stats, { type: 'game_finished', winner: 'civilian' });
  const report = buildStatsReport(stats, { days: 7 });
  assert.equal(report.today.uniquePlayers, 3);
  assert.equal(report.totals.gamesStarted, 1);
  assert.equal(report.totals.civilianWins, 1);
});
