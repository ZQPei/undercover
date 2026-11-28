// Companion test bots for Undercover local/LAN/online testing.
// Usage: node scripts/bots.mjs <ROOM_CODE> [BOT_COUNT=4] [SERVER_URL=http://127.0.0.1:8769]

const BOT_NAMES = [
  '福尔摩斯(Bot)', '华生(Bot)', '柯南(Bot)', '怪盗基德(Bot)', '波洛(Bot)',
  '金田一(Bot)', '明智小五郎(Bot)', '包青天(Bot)', '狄仁杰(Bot)', '宋慈(Bot)', '马普尔(Bot)',
];

const code = String(process.argv[2] ?? '').trim().toUpperCase();
const count = Math.max(1, Math.min(11, Number(process.argv[3] ?? 4) || 4));
const baseUrl = String(process.argv[4] ?? 'http://127.0.0.1:8769').replace(/\/$/, '');

if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) {
  console.error('用法: node scripts/bots.mjs <6位房间号> [机器人数=4] [服务地址]');
  process.exit(1);
}

async function api(path, body, token) {
  const res = await fetch(baseUrl + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${res.status} ${data.error || '请求失败'}`);
  return data;
}

const bots = [];
for (let i = 0; i < count; i++) {
  const name = BOT_NAMES[i] || `侦探${i + 1}(Bot)`;
  const joined = await api(`/api/rooms/${code}/join`, { name });
  bots.push({ name, id: joined.room.you, token: joined.token, actedKey: '' });
  console.log(`[加入成功] ${name} -> 房间 ${code} (${joined.room.members.length} 人)`);
}

console.log(`\n已为房间 ${code} 补齐 ${bots.length} 名陪玩机器人！请在浏览器点击开始发词。\n`);
const pick = arr => arr[Math.floor(Math.random() * arr.length)];

async function tick() {
  for (const bot of bots) {
    try {
      const data = await api(`/api/rooms/${code}`, null, bot.token);
      const g = data.room?.state;
      if (!g || g.isGameOver) { bot.actedKey = ''; continue; }

      const key = `${g.phase}:${g.round}:${g.vote?.pk ?? ''}`;
      if (bot.actedKey === key) continue;

      if (g.phase === 'describe' && g.self.alive && !g.clues?.[bot.id]) {
        const clue = g.self.isBlank ? '我觉得大家说的都很有道理，很常见！' : '日常生活中经常能见到或用到它。';
        await api(`/api/rooms/${code}/action`, { action: { type: 'SUBMIT_CLUE', text: clue } }, bot.token);
        bot.actedKey = key;
      } else if (g.phase === 'vote' && g.vote?.canVote && !g.vote.yourVote) {
        const cands = g.vote.candidates.filter(id => id !== bot.id);
        const targetId = pick(cands) || g.vote.candidates[0];
        await api(`/api/rooms/${code}/action`, { action: { type: 'VOTE', targetId } }, bot.token);
        bot.actedKey = key;
      } else if (g.phase === 'blank_guess' && g.blankGuessPending?.isYou) {
        await api(`/api/rooms/${code}/action`, { action: { type: 'BLANK_SKIP_GUESS' } }, bot.token);
        bot.actedKey = key;
      }
    } catch (err) {
      if (String(err.message).includes('404')) process.exit(0);
    }
  }
}

setInterval(() => { void tick(); }, 1000);
