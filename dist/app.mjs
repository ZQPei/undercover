import { CATEGORIES, WORD_PAIRS } from './engine/words.mjs';
import {
  createGame,
  defaultConfigForCount,
  validateConfig,
  viewForPlayer,
} from './engine/game.mjs';
import { generateQrSvg } from './qr.mjs';

const appEl = document.querySelector('#app');
const modalEl = document.querySelector('#modal');
const toastEl = document.querySelector('#toast');
const topbarRoomBtn = document.querySelector('#topbar-room-btn');
const statsBtn = document.querySelector('#stats-btn');
const rulesBtn = document.querySelector('#rules-btn');
const themeBtn = document.querySelector('#theme-btn');
const brandHomeBtn = document.querySelector('#brand-home');

const ROOM_SERVER = document.querySelector('meta[name="room-server"]')?.content?.trim() || '';
const SESSION_KEY = 'undercover.online.session';
const VISITOR_KEY = 'undercover.visitor.id';
const NICK_KEY = 'undercover.nickname';
const THEME_KEY = 'play-hub-theme';
const ROOM_CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;

const ROLE_LABELS = {
  civilian: '平民',
  undercover: '卧底',
  blank: '白板',
};

const esc = value =>
  String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);

const normalizeCode = raw => String(raw ?? '').trim().toUpperCase();

const state = {
  screen: 'home', // 'home' | 'lobby' | 'game' | 'passplay'
  onlineAvailable: null,
  serverError: '',
  room: null,
  token: '',
  requestedRoom: '',
  nickname: loadString(NICK_KEY, ''),
  createMode: 'full',
  secretVisible: false,
  selectedTarget: '',
  clueDraft: '',
  guessDraft: '',
  customOpen: false,
  customCiv: '',
  customSpy: '',
  sending: false,
  disconnected: false,
  pollTimer: null,
  lastPhaseKey: '',
  // Offline pass-and-play dealer
  pass: {
    step: 'setup', // 'setup' | 'cover' | 'reveal' | 'board'
    names: ['1号玩家', '2号玩家', '3号玩家', '4号玩家', '5号玩家', '6号玩家'],
    config: defaultConfigForCount(6),
    customConfig: false,
    usedPairIds: [],
    game: null,
    cursor: 0,
    revealedAll: false,
  },
};

function loadString(key, fallback = '') {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function saveString(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}
function readSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch { return null; }
}
function getRoomToken(code) { return loadString(`${SESSION_KEY}.${code}`, ''); }
function saveRoomSession(code, token) {
  saveString(SESSION_KEY, JSON.stringify({ id: code }));
  saveString(`${SESSION_KEY}.${code}`, token);
}
function clearRoomSession() {
  try { localStorage.removeItem(SESSION_KEY); } catch {}
}
function getVisitorId() {
  let id = loadString(VISITOR_KEY, '');
  if (!id) {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    id = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    saveString(VISITOR_KEY, id);
  }
  return id;
}

let toastTimer = null;
function showToast(text, isError = false) {
  clearTimeout(toastTimer);
  toastEl.textContent = text;
  toastEl.classList.toggle('error', isError);
  toastEl.hidden = false;
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, isError ? 3600 : 2400);
}

// --- Theme ---
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
function isDarkTheme() {
  const explicit = document.documentElement.dataset.theme;
  if (explicit === 'dark') return true;
  if (explicit === 'light') return false;
  return systemDark.matches;
}
function updateThemeButton() {
  const dark = isDarkTheme();
  themeBtn.textContent = dark ? '浅色' : '深色';
  themeBtn.setAttribute('aria-pressed', String(dark));
}
themeBtn.addEventListener('click', () => {
  const next = isDarkTheme() ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  saveString(THEME_KEY, next);
  updateThemeButton();
});
systemDark.addEventListener('change', updateThemeButton);
updateThemeButton();

// --- Network ---
function apiOrigin() { return ROOM_SERVER || location.origin; }

async function apiRequest(path, body = null, seatToken = '') {
  const response = await fetch(new URL(path, apiOrigin()), {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body ? { 'Content-Type': 'application/json', 'X-Visitor-Id': getVisitorId() } : {}),
      ...(seatToken ? { Authorization: 'Bearer ' + seatToken } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
    signal: AbortSignal.timeout(7000),
  });
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('联机服务尚未启动。');
  }
  const data = await response.json();
  if (!response.ok) {
    const err = new Error(data.error || '请求失败，请重试。');
    err.status = response.status;
    throw err;
  }
  return data;
}

async function checkServerHealth() {
  try {
    const data = await apiRequest('/api/health');
    state.onlineAvailable = Boolean(data?.online);
    state.serverError = '';
  } catch {
    state.onlineAvailable = false;
    state.serverError = ROOM_SERVER
      ? '公网联机服务器暂时无法连通，请稍后重试。'
      : '当前为纯静态页面，尚未配置公网联机房间服务。';
  }
}

function inviteUrl(room = state.room) {
  if (!room) return '';
  const base = room.publicOrigin || (location.origin + location.pathname);
  const url = new URL(base);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', room.id);
  return url.href;
}

function setUrlRoom(code) {
  const url = new URL(location.href);
  if (code) url.searchParams.set('room', code);
  else url.searchParams.delete('room');
  history.replaceState(null, '', url);
}

function stopPolling() {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
}
function schedulePoll() {
  stopPolling();
  if (!state.room) return;
  state.pollTimer = setTimeout(pollRoom, document.hidden ? 4500 : 1200);
}

function applyRoomSnapshot(nextRoom) {
  if (!nextRoom) return;
  if (state.room && state.room.id === nextRoom.id && state.room.revision >= nextRoom.revision) return;

  const prevPhaseKey = state.lastPhaseKey;
  const g = nextRoom.state;
  const nextPhaseKey = g ? `${g.phase}:${g.round}:${g.vote?.pk ?? ''}` : 'lobby';

  state.room = nextRoom;
  state.screen = g ? 'game' : 'lobby';
  state.lastPhaseKey = nextPhaseKey;

  if (prevPhaseKey !== nextPhaseKey) {
    state.selectedTarget = '';
    state.clueDraft = '';
    state.guessDraft = '';
    if (!g) state.secretVisible = false;
  }

  // Preserve active text input focus & selection during background poll refreshes
  const activeId = document.activeElement?.id || '';
  const selStart = document.activeElement?.selectionStart;
  const selEnd = document.activeElement?.selectionEnd;

  render();

  if (activeId && ['clue-input', 'blank-guess-input', 'custom-civ', 'custom-spy'].includes(activeId)) {
    const el = document.getElementById(activeId);
    if (el) {
      el.focus();
      if (typeof selStart === 'number' && typeof selEnd === 'number') {
        try { el.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }
}

async function pollRoom() {
  const current = state.room;
  if (!current) return;
  try {
    const data = await apiRequest(`/api/rooms/${current.id}?since=${current.revision}`, null, state.token);
    if (state.room?.id !== current.id) return;
    if (state.disconnected) { state.disconnected = false; render(); }
    if (data.room) applyRoomSnapshot(data.room);
  } catch (err) {
    if (state.room?.id !== current.id) return;
    if (err.status === 404 || err.status === 401) {
      stopPolling();
      state.room = null;
      state.token = '';
      state.screen = 'home';
      setUrlRoom('');
      showToast(err.message || '房间已失效。', true);
      render();
      return;
    }
    if (!state.disconnected) { state.disconnected = true; render(); }
  } finally {
    if (state.room) schedulePoll();
  }
}

async function postRoom(endpoint, body = {}) {
  if (!state.room || state.sending) return;
  state.sending = true;
  render();
  try {
    const data = await apiRequest(`/api/rooms/${state.room.id}/${endpoint}`, body, state.token);
    if (data.left) {
      stopPolling();
      state.room = null;
      state.token = '';
      state.screen = 'home';
      clearRoomSession();
      setUrlRoom('');
      showToast('已退出房间。');
      return;
    }
    if (data.room) applyRoomSnapshot(data.room);
  } catch (err) {
    showToast(err.message || '操作失败，请重试。', true);
    if (err.status === 409) void pollRoom();
  } finally {
    state.sending = false;
    render();
  }
}

async function tryResumeRoom(code) {
  const normalized = normalizeCode(code);
  if (!ROOM_CODE_RE.test(normalized)) return false;
  const savedToken = getRoomToken(normalized);
  if (!savedToken) return false;
  try {
    const data = await apiRequest(`/api/rooms/${normalized}`, null, savedToken);
    if (data.room) {
      state.token = savedToken;
      state.requestedRoom = '';
      setUrlRoom(data.room.id);
      applyRoomSnapshot(data.room);
      schedulePoll();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function copyText(text, okMessage = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMessage);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(okMessage);
    } catch {
      showToast('请手动长按复制链接。', true);
    }
    ta.remove();
  }
}

// --- Modals ---
function openInviteModal() {
  if (!state.room) return;
  const url = inviteUrl();
  const qr = generateQrSvg(url);
  modalEl.innerHTML = `
    <div class="modal-header">
      <h2 id="modal-title">邀请好友加入房间</h2>
      <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
    </div>
    <div class="form-stack">
      <div class="room-code-box">
        <div>
          <div class="muted small">6 位房间号</div>
          <div class="room-code-value">${esc(state.room.id)}</div>
        </div>
        <button type="button" class="btn btn-sm" data-copy-code="${esc(state.room.id)}">复制房间号</button>
      </div>
      ${qr ? `<div class="qr-wrap">${qr}<span class="muted small">微信或手机相机扫码即可直达本房间</span></div>` : ''}
      <div class="field">
        <label>邀请链接</label>
        <input class="input" type="url" readonly value="${esc(url)}">
      </div>
      <button type="button" class="btn btn-primary btn-block" data-copy-url="${esc(url)}">复制邀请链接发到微信群</button>
    </div>
  `;
  modalEl.showModal();
}

function renderStatsContent(report) {
  const t = report.totals || {};
  const today = report.today || {};
  const decided = (t.civilianWins || 0) + (t.undercoverWins || 0) + (t.blankWins || 0);
  const civRate = decided > 0 ? Math.round(((t.civilianWins || 0) / decided) * 100) : null;

  const recent14 = (report.daily || []).slice(0, 14).reverse();
  const maxGames = Math.max(1, ...recent14.map(d => d.gamesStarted || 0));
  const barsHtml = recent14
    .map(d => {
      const val = d.gamesStarted || 0;
      const pct = val > 0 ? Math.max(12, Math.round((val / maxGames) * 100)) : 0;
      return `
        <div class="bar-col" title="${esc(d.date)}：${val} 盘，${d.uniquePlayers} 人">
          <div class="bar-fill ${val === 0 ? 'zero' : ''}" style="height: ${val === 0 ? 4 : Math.round(pct * 0.78)}px;"></div>
          <span class="bar-day">${esc(d.date.slice(8))}</span>
        </div>
      `;
    })
    .join('');

  const tableRows = (report.daily || [])
    .filter((d, idx) => idx < 7 || d.gamesStarted > 0 || d.roomsCreated > 0 || d.uniquePlayers > 0)
    .map(d => {
      const modeDetail = `${d.fullGamesStarted}/${d.dealerGamesStarted}/${d.offlineGamesStarted}`;
      return `
        <tr>
          <td><strong>${esc(d.date)}</strong>${d.date === report.todayDate ? ' <span class="tag mint">今日</span>' : ''}</td>
          <td>${d.uniquePlayers}</td>
          <td><strong>${d.gamesStarted}</strong> <span class="muted small">(${modeDetail})</span></td>
          <td>${d.roomsCreated}</td>
          <td>${d.gamesFinished} <span class="muted small">(${d.civilianWins}平/${d.undercoverWins}卧/${d.blankWins}白)</span></td>
        </tr>
      `;
    })
    .join('');

  return `
    <div class="stats-kpi-grid">
      <div class="kpi-card">
        <span class="kpi-label">独立使用人数（今日 / 累积）</span>
        <div class="kpi-main">${today.uniquePlayers ?? 0} / ${t.uniquePlayers ?? 0}</div>
        <span class="kpi-sub">累积参战座次 ${t.gamePlayerSeats ?? 0} 人次</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">开局盘数（今日 / 累积）</span>
        <div class="kpi-main">${today.gamesStarted ?? 0} / ${t.gamesStarted ?? 0}</div>
        <span class="kpi-sub">线上 ${t.fullGamesStarted ?? 0} · 面杀 ${t.dealerGamesStarted ?? 0} · 传阅 ${t.offlineGamesStarted ?? 0}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">创建房间数（今日 / 累积）</span>
        <div class="kpi-main">${today.roomsCreated ?? 0} / ${t.roomsCreated ?? 0}</div>
        <span class="kpi-sub">累积入座 ${t.playerJoins ?? 0} 人次</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">完赛盘数与胜率（累积）</span>
        <div class="kpi-main">${t.gamesFinished ?? 0} 盘</div>
        <span class="kpi-sub">${civRate !== null ? `平民 ${t.civilianWins} (${civRate}%) · 卧底 ${t.undercoverWins} · 白板 ${t.blankWins}` : '暂无完赛胜负记录'}</span>
      </div>
    </div>
    <div class="rules-section">
      <h3>近 14 天每日开局盘数趋势</h3>
      <div class="stats-bars">${barsHtml}</div>
    </div>
    <div class="rules-section" style="margin-bottom: 0;">
      <h3>每日明细（北京时间 · 盘数括号内为 线上/面杀/传阅）</h3>
      <div class="table-scroll">
        <table class="history-table" style="min-width: 460px;">
          <thead><tr><th>日期</th><th>独立人数</th><th>开局盘数</th><th>建房数</th><th>完赛 (平/卧/白)</th></tr></thead>
          <tbody>${tableRows}</tbody>
        </table>
      </div>
    </div>
  `;
}

function formatDuration(sec) {
  if (!sec || sec < 1) return '';
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function buildUndercoverCopyText(m) {
  const winText =
    m.winner === 'civilian'
      ? '平民阵营获胜'
      : m.winner === 'undercover'
        ? '卧底阵营获胜'
        : m.winner === 'blank'
          ? '白板绝境独赢'
          : '复盘揭晓';
  const lines = [
    `【谁是卧底战报】${m.timeText} · ${m.playerCount}人${m.mode === 'dealer' ? '面杀局' : '线上局'}`,
    `结果：${winText}`,
    `平民词「${m.civilianWord}」 vs 卧底词「${m.undercoverWord}」`,
    '',
    '玩家身份：',
    ...m.players.map(p => `${p.seat}号 ${p.name} - ${p.roleName}${p.word ? `(${p.word})` : ''}${p.alive ? ' [存活]' : ` [R${p.eliminatedRound ?? ''}出局]`}`),
  ];
  return lines.join('\n');
}

function renderMatchListContent(data) {
  if (!data.matches || data.matches.length === 0) {
    return `<div class="banner"><span>暂无已完赛的对局记录。完整打完一局（或面杀揭晓词底）后会自动永久归档在这里。</span></div>`;
  }
  return `
    <div class="muted small" style="margin-bottom: 0.65rem;">共归档 <strong>${data.total}</strong> 局完整战报，点击任意一局查看词底、玩家身份与投票过程：</div>
    <div class="match-list">
      ${data.matches
        .map(m => {
          const winTag =
            m.winner === 'civilian'
              ? '<span class="tag mint">平民胜</span>'
              : m.winner === 'undercover'
                ? '<span class="tag spy">卧底胜</span>'
                : m.winner === 'blank'
                  ? '<span class="tag blank">白板胜</span>'
                  : '<span class="tag amber">揭晓</span>';
          const names = m.players.map(p => `${p.seat}号${p.name}(${p.roleName})`).join(' · ');
          return `
            <button type="button" class="match-item" data-match-id="${esc(m.id)}">
              <div class="match-item-head">
                <strong>${esc(m.timeText)} · ${m.playerCount}人 · ${esc(m.civilianWord)} / ${esc(m.undercoverWord)}</strong>
                <div class="btn-row">${winTag}<span class="tag">${esc(m.roomId)}</span></div>
              </div>
              <div class="match-players-line">${esc(names)}</div>
            </button>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderMatchDetailContent(m) {
  const playerLabel = id => {
    const p = m.players.find(x => x.id === id);
    return p ? `${p.seat}号 ${p.name}` : id;
  };
  const winLabel =
    m.winner === 'civilian'
      ? '平民阵营获胜'
      : m.winner === 'undercover'
        ? '卧底阵营获胜'
        : m.winner === 'blank'
          ? '白板绝境独赢'
          : '复盘揭晓';
  const winTone = m.winner === 'civilian' ? 'mint' : m.winner === 'undercover' ? 'spy' : m.winner === 'blank' ? 'blank' : 'amber';
  const dur = formatDuration(m.durationSec);

  const playerCards = m.players
    .map(p => {
      const tone = p.role === 'civilian' ? 'mint' : p.role === 'undercover' ? 'spy' : 'blank';
      return `
        <div class="player-tile revealed-${p.role} ${p.alive ? '' : 'dead'}">
          <div class="player-head">
            <span class="seat-num">${p.seat}</span>
            <strong class="seat-name" style="flex:1;">${esc(p.name)}</strong>
          </div>
          <div class="player-badges">
            <span class="tag ${tone}">${esc(p.roleName)}${p.word ? ` · ${esc(p.word)}` : ''}</span>
            <span class="tag">${p.alive ? '存活' : `R${p.eliminatedRound ?? ''}出局`}</span>
          </div>
        </div>
      `;
    })
    .join('');

  const voteRows = (m.voteHistory || [])
    .map(v => {
      const detail = Object.entries(v.votes || {})
        .map(([voterId, targetId]) => `${playerLabel(voterId)}→${playerLabel(targetId)}`)
        .join('，');
      const res = v.topIds.length === 0
        ? '无人得票'
        : v.topIds.length > 1
          ? `平票(${v.topIds.map(playerLabel).join('/')})`
          : `${playerLabel(v.topIds[0])} (${v.maxVotes}票)`;
      return `<tr><td>R${v.round}${v.pk === 2 ? ' PK' : ''}</td><td><strong>${esc(res)}</strong></td><td>${esc(detail)}</td></tr>`;
    })
    .join('');

  const cluesHtml = m.clueHistory?.length
    ? `<div class="rules-section">
        <h3>文字线索墙</h3>
        <div class="clue-list">
          ${m.clueHistory
            .map(
              r =>
                `<div class="clue-item" style="flex-direction:column; gap:0.25rem;">
                  <span class="tag amber">第 ${r.round} 轮</span>
                  <div class="small">${r.clues.map(c => `<strong>${esc(playerLabel(c.playerId))}</strong>：${esc(c.text)}`).join('<br>')}</div>
                </div>`,
            )
            .join('')}
        </div>
      </div>`
    : '';

  const blankHtml = m.blankGuess
    ? `<div class="banner ${m.blankGuess.hit ? 'blank' : 'amber'}" style="margin-bottom: 0.9rem;">
        <span>白板反猜：<strong>${esc(playerLabel(m.blankGuess.playerId))}</strong> ${m.blankGuess.guess ? `猜测「${esc(m.blankGuess.guess)}」（${m.blankGuess.hit ? '猜中反杀！' : '未猜中'}）` : '放弃猜词'}</span>
      </div>`
    : '';

  return `
    <div class="btn-row" style="justify-content: space-between; margin-bottom: 0.8rem;">
      <button type="button" class="btn btn-sm" data-modal-tab="history">← 返回对局列表</button>
      <button type="button" class="btn btn-sm btn-primary" data-copy-match>复制微信战报</button>
    </div>
    <div class="banner ${winTone}" style="margin-bottom: 0.8rem;">
      <div>
        <strong>${winLabel} · ${m.playerCount}人${m.mode === 'dealer' ? '面杀' : '线上'}</strong>
        <div class="small muted">${esc(m.timeText)}${dur ? ` · 用时 ${dur}` : ''} · 房间 ${esc(m.roomId)}</div>
        <div class="small" style="margin-top:0.2rem;">${esc(m.winReason || '')}</div>
      </div>
    </div>
    <div class="word-pair-compare" style="margin-bottom: 0.9rem;">
      <div class="word-pair-card civilian"><span class="tag mint">平民词</span><strong>${esc(m.civilianWord)}</strong></div>
      <div class="word-pair-card undercover"><span class="tag spy">卧底词</span><strong>${esc(m.undercoverWord)}</strong></div>
    </div>
    ${blankHtml}
    <div class="rules-section">
      <h3>全员身份与词语</h3>
      <div class="players-grid">${playerCards}</div>
    </div>
    ${cluesHtml}
    ${
      voteRows
        ? `<div class="rules-section" style="margin-bottom:0;">
            <h3>投票明细</h3>
            <div class="table-scroll">
              <table class="history-table">
                <thead><tr><th>轮次</th><th>结果</th><th>明细</th></tr></thead>
                <tbody>${voteRows}</tbody>
              </table>
            </div>
          </div>`
        : ''
    }
  `;
}

let activeMatchDetail = null;

function renderModalTabs(activeTab) {
  return `
    <div class="modal-tabs" role="tablist">
      <button type="button" class="modal-tab ${activeTab === 'stats' ? 'active' : ''}" data-modal-tab="stats">数据统计</button>
      <button type="button" class="modal-tab ${activeTab === 'history' ? 'active' : ''}" data-modal-tab="history">对局记录</button>
    </div>
  `;
}

async function openStatsModal(tab = 'stats') {
  activeMatchDetail = null;
  modalEl.innerHTML = `
    <div class="modal-header">
      <h2 id="modal-title">谁是卧底战绩与复盘</h2>
      <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
    </div>
    ${renderModalTabs(tab)}
    <p class="muted">正在加载数据…</p>
  `;
  if (!modalEl.open) modalEl.showModal();
  try {
    if (tab === 'history') {
      const data = await apiRequest('/api/matches?limit=30');
      modalEl.innerHTML = `
        <div class="modal-header">
          <h2 id="modal-title">谁是卧底战绩与复盘</h2>
          <div class="btn-row">
            <button type="button" class="btn btn-sm" data-modal-tab="history">刷新</button>
            <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
          </div>
        </div>
        ${renderModalTabs('history')}
        ${renderMatchListContent(data)}
      `;
    } else {
      const report = await apiRequest('/api/stats?days=30');
      modalEl.innerHTML = `
        <div class="modal-header">
          <h2 id="modal-title">谁是卧底战绩与复盘</h2>
          <div class="btn-row">
            <button type="button" class="btn btn-sm" data-modal-tab="stats">刷新</button>
            <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
          </div>
        </div>
        ${renderModalTabs('stats')}
        ${renderStatsContent(report)}
      `;
    }
  } catch (err) {
    modalEl.innerHTML = `
      <div class="modal-header">
        <h2 id="modal-title">谁是卧底战绩与复盘</h2>
        <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
      </div>
      ${renderModalTabs(tab)}
      <div class="banner spy"><span>${esc(err.message || '暂时无法获取数据。')}</span></div>
    `;
  }
}

async function openMatchDetail(matchId) {
  modalEl.innerHTML = `
    <div class="modal-header">
      <h2 id="modal-title">对局过程复盘</h2>
      <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
    </div>
    <p class="muted">正在加载对局详情…</p>
  `;
  if (!modalEl.open) modalEl.showModal();
  try {
    const data = await apiRequest('/api/matches/' + encodeURIComponent(matchId));
    activeMatchDetail = data.match;
    modalEl.innerHTML = `
      <div class="modal-header">
        <h2 id="modal-title">对局过程复盘</h2>
        <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
      </div>
      ${renderMatchDetailContent(data.match)}
    `;
  } catch (err) {
    modalEl.innerHTML = `
      <div class="modal-header">
        <h2 id="modal-title">对局过程复盘</h2>
        <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
      </div>
      <div class="banner spy"><span>${esc(err.message || '加载对局详情失败。')}</span></div>
      <div style="margin-top:0.8rem;"><button type="button" class="btn btn-sm" data-modal-tab="history">← 返回对局列表</button></div>
    `;
  }
}

function openRulesModal() {
  modalEl.innerHTML = `
    <div class="modal-header">
      <h2 id="modal-title">谁是卧底规则说明</h2>
      <button type="button" class="btn btn-sm" data-modal-close>关闭</button>
    </div>
    <div class="rules-section">
      <h3>核心玩法（3–12 人）</h3>
      <div class="muted small">
        • <strong>秘密领词</strong>：多数「平民」拿到同一个词语，少数「卧底」拿到高度相似的另一个词语；<strong>游戏不会告诉你自己是平民还是卧底</strong>，需要边听别人描述边判断！<br>
        • <strong>白板角色（可选）</strong>：白板没有词语，只能靠听别人的描述猜测平民词并伪装混过去。<br>
        • <strong>轮流描述</strong>：每轮大家依次用一句话描述自己的词，<strong>不能直接说出词语中包含的字</strong>，也不能太露骨（否则容易被白板/卧底猜到）。支持线下口头描述，也可以在页面提交文字线索。<br>
        • <strong>投票淘汰</strong>：全员秘密投票选出最像卧底的玩家（不能投自己），得票最高者出局；平票则进入 PK 补充发言再投一轮。<br>
        • <strong>白板绝境反猜</strong>：若白板被投票出局，有一次机会猜出平民词；猜中则<strong>白板直接反杀独赢</strong>！
      </div>
    </div>
    <div class="rules-section" style="margin-bottom: 0;">
      <h3>胜负判定</h3>
      <div class="muted small">
        • <strong>平民胜利</strong>：所有卧底和白板全部被淘汰出局。<br>
        • <strong>卧底 / 白板胜利</strong>：6 人及以上局撑到场上仅剩 <strong>3 人</strong>（3–5 人局撑到仅剩 <strong>2 人</strong>）且仍有卧底或白板存活，即潜伏成功获胜！<br>
        • 内置 <strong>${WORD_PAIRS.length} 组</strong>精选词库（同房间再来一局自动避开已用词对），也支持房主自定义内部梗词对。
      </div>
    </div>
  `;
  modalEl.showModal();
}

// --- Render Helpers ---
function renderTopbar() {
  if (state.room) {
    topbarRoomBtn.hidden = false;
    topbarRoomBtn.textContent = `房间 ${state.room.id}`;
  } else {
    topbarRoomBtn.hidden = true;
  }
}

function renderConfigSummary(count, config) {
  const target = Math.max(3, Math.min(12, count));
  const check = validateConfig(target, config);
  if (check.error) return `<div class="banner spy"><span>${esc(check.error)}</span></div>`;
  const catName = config.hasCustomWords || config.customWords
    ? '房主自定义词对'
    : (CATEGORIES[config.category]?.name || '全部混合');
  return `
    <div class="banner">
      <div>
        <div><strong>${target} 人局配置</strong>：${check.civilianCount} 平民 · ${config.undercoverCount} 卧底${config.blankCount ? ` · ${config.blankCount} 白板` : ''}</div>
        <div class="muted small">词库：${esc(catName)}${config.blankCount && config.allowBlankGuess ? ' · 开启白板反猜' : ''}</div>
      </div>
    </div>
  `;
}

function renderSecretWordCard(g) {
  const me = g.self;
  if (!state.secretVisible) {
    return `
      <section class="card">
        <button type="button" class="secret-toggle" data-action="toggle-secret">
          <div>
            <strong>我的秘密词语（已防偷窥隐藏）</strong>
            <div class="muted small">你是 ${me.seat} 号位「${esc(me.name)}」${me.alive ? '' : ' · 已出局'}，点击查看你的词语</div>
          </div>
          <span class="tag mint">点击查看</span>
        </button>
      </section>
    `;
  }

  const body = me.isBlank
    ? `
      <div class="word-reveal-box is-blank">
        <span class="tag blank" style="justify-self: center;">白板身份</span>
        <div class="word-big">（无词语）</div>
        <div class="muted small">你是白板！请认真听大家描述并推测平民词，巧妙隐藏自己。</div>
      </div>
    `
    : `
      <div class="word-reveal-box">
        <span class="tag mint" style="justify-self: center;">你的秘密词语</span>
        <div class="word-big">${esc(me.word)}</div>
        <div class="muted small">注意：系统不会告诉你自己是平民还是卧底，请根据大家描述自行判断！</div>
      </div>
    `;

  return `
    <section class="card">
      <button type="button" class="secret-toggle" data-action="toggle-secret">
        <div>
          <strong>我的秘密词语（已展开）</strong>
          <div class="muted small">看完请随时点击此处收起，避免旁边人瞄到屏幕</div>
        </div>
        <span class="tag">点击隐藏</span>
      </button>
      ${body}
    </section>
  `;
}

// --- Screens ---
function renderHome() {
  const lastSession = readSession();
  const isLocalStatic =
    ['127.0.0.1', 'localhost'].includes(location.hostname) && location.port === '8765';
  const prefilledCode = state.requestedRoom || '';

  let serverBanner = '';
  if (state.onlineAvailable === false) {
    if (isLocalStatic) {
      const target = `http://127.0.0.1:8769/${prefilledCode ? '?room=' + prefilledCode : ''}`;
      serverBanner = `
        <div class="banner amber">
          <span>本地静态预览未包含联机 API，请通过本地联机服务打开（端口 8769）。</span>
          <a class="btn btn-sm btn-primary" href="${esc(target)}">打开联机大厅</a>
        </div>
      `;
    } else {
      serverBanner = `
        <div class="banner">
          <span>${esc(state.serverError)} 你仍可使用下方的<strong>单机传阅发词器</strong>离线开局。</span>
        </div>
      `;
    }
  }

  const resumeBanner =
    state.onlineAvailable && lastSession?.id && getRoomToken(lastSession.id) && !prefilledCode
      ? `
        <div class="banner mint">
          <span>检测到你上次所在的谁是卧底房间 <strong>${esc(lastSession.id)}</strong></span>
          <button type="button" class="btn btn-sm btn-primary" data-action="resume-room" data-code="${esc(lastSession.id)}">快速回到房间</button>
        </div>
      `
      : '';

  const onlineDisabled = state.onlineAvailable === false ? 'disabled' : '';

  const joinCard = `
    <section class="card">
      <h2 class="card-title">
        <span>加入房间</span>
        <span class="tag amber">输入 6 位房间号</span>
      </h2>
      <form class="form-stack" id="join-form">
        <div class="field">
          <label for="join-code">房间号</label>
          <input id="join-code" name="room" class="input input-code" type="text" maxlength="6" placeholder="例如 S8K2N4" value="${esc(prefilledCode)}" autocomplete="off" required ${onlineDisabled}>
        </div>
        <div class="field">
          <label for="join-name">你的昵称</label>
          <input id="join-name" name="name" class="input" type="text" maxlength="16" placeholder="输入在桌上显示的名字" value="${esc(state.nickname)}" autocomplete="nickname" required ${onlineDisabled}>
        </div>
        <button type="submit" class="btn btn-primary btn-block" ${onlineDisabled || state.sending ? 'disabled' : ''}>
          ${state.sending ? '正在加入…' : '加入联机房间'}
        </button>
      </form>
    </section>
  `;

  const createCard = `
    <section class="card">
      <h2 class="card-title">
        <span>创建联机房间</span>
        <span class="tag">3–12 人</span>
      </h2>
      <form class="form-stack" id="create-form">
        <div class="field">
          <label for="create-name">房主昵称</label>
          <input id="create-name" name="name" class="input" type="text" maxlength="16" placeholder="输入你的昵称" value="${esc(state.nickname)}" autocomplete="nickname" required ${onlineDisabled}>
        </div>
        <div class="field">
          <label>选择默认玩法（建房后仍可切换）</label>
          <div class="mode-switch">
            <button type="button" class="mode-option ${state.createMode === 'full' ? 'active' : ''}" data-action="pick-create-mode" data-mode="full">
              <strong>完整线上局</strong>
              <span>发词、可选文字线索墙、秘密公投 PK、白板绝境反猜</span>
            </button>
            <button type="button" class="mode-option ${state.createMode === 'dealer' ? 'active' : ''}" data-action="pick-create-mode" data-mode="dealer">
              <strong>面杀发词助手</strong>
              <span>扫码领词 + 防偷窥遮罩 + 房主点选淘汰与一键揭晓</span>
            </button>
          </div>
        </div>
        <button type="submit" class="btn btn-primary btn-block" ${onlineDisabled || state.sending ? 'disabled' : ''}>
          ${state.sending ? '正在创建…' : '创建房间并生成邀请码'}
        </button>
      </form>
    </section>
  `;

  appEl.innerHTML = `
    <section class="hero">
      <div class="hero-badge">PARTY DETECTIVE · UNDERCOVER</div>
      <h1>密语潜行 · 谁是卧底</h1>
      <p>3–12 人微信联机与聚会发词神器。内置 ${WORD_PAIRS.length} 组精选词库、支持白板绝境反猜、自定义内部梗词对与自动防重复发词。</p>
    </section>
    ${serverBanner}
    ${resumeBanner}
    <div class="home-grid">
      ${prefilledCode ? joinCard + createCard : createCard + joinCard}
    </div>
    <section class="card">
      <div class="card-title">
        <span>单机传阅发词器</span>
        <span class="tag mint">零网络离线可用</span>
      </div>
      <p class="muted" style="margin: 0 0 0.85rem;">
        饭局聚会想用一台手机轮流看词？支持 3–12 人、白板与精选词库，点完即玩无需联机。
      </p>
      <button type="button" class="btn" data-action="open-passplay">打开单机传阅发词器 →</button>
    </section>
  `;
}

function renderLobby() {
  const room = state.room;
  const isOwner = room.you === room.owner;
  const count = room.members.length;
  const url = inviteUrl(room);
  const qr = generateQrSvg(url);
  const canStart = isOwner && count >= 3 && count <= 12 && room.configValid && !state.sending;
  const cfg = room.config;
  const disabledAttr = !isOwner || state.sending ? 'disabled' : '';

  const seatsHtml = room.members
    .map((m, idx) => {
      const isMe = m.id === room.you;
      const isHost = m.id === room.owner;
      return `
        <li class="seat-item ${isMe ? 'is-me' : ''}">
          <div class="seat-left">
            <span class="seat-num">${m.seat}</span>
            <span class="seat-name">${esc(m.name)}</span>
            ${isHost ? '<span class="tag amber">房主</span>' : ''}
            ${isMe ? '<span class="tag">你</span>' : ''}
          </div>
          ${
            isOwner
              ? `<div class="seat-controls">
                  <button type="button" class="icon-btn" title="向前调座" data-action="reorder" data-id="${esc(m.id)}" data-dir="up" ${idx === 0 || state.sending ? 'disabled' : ''}>↑</button>
                  <button type="button" class="icon-btn" title="向后调座" data-action="reorder" data-id="${esc(m.id)}" data-dir="down" ${idx === count - 1 || state.sending ? 'disabled' : ''}>↓</button>
                  ${!isHost ? `<button type="button" class="icon-btn" title="移除玩家" data-action="kick" data-id="${esc(m.id)}" ${state.sending ? 'disabled' : ''}>✕</button>` : ''}
                </div>`
              : ''
          }
        </li>
      `;
    })
    .join('');

  const catChips = Object.values(CATEGORIES)
    .map(
      cat =>
        `<button type="button" class="chip ${!cfg.hasCustomWords && cfg.category === cat.id ? 'on' : ''}" data-action="config-cat" data-cat="${cat.id}" ${disabledAttr}>${esc(cat.name)}</button>`,
    )
    .join('');

  const customSection = isOwner
    ? state.customOpen || cfg.customWords
      ? `
        <div class="banner" style="flex-direction: column; align-items: stretch;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <strong>自定义词对（仅房主可见，开局后自动清空）</strong>
            <button type="button" class="btn btn-sm btn-ghost" data-action="clear-custom">改回随机词库</button>
          </div>
          <div class="home-grid" style="margin-top:0.35rem;">
            <input id="custom-civ" class="input" type="text" maxlength="20" placeholder="输入平民词（例如：字节跳动）" value="${esc(state.customCiv || cfg.customWords?.civilian || '')}">
            <input id="custom-spy" class="input" type="text" maxlength="20" placeholder="输入卧底词（例如：阿里巴巴）" value="${esc(state.customSpy || cfg.customWords?.undercover || '')}">
          </div>
          <div class="btn-row" style="margin-top:0.35rem;">
            <button type="button" class="btn btn-sm btn-primary" data-action="save-custom" ${state.sending ? 'disabled' : ''}>保存本局自定义词</button>
            ${cfg.customWords ? '<span class="tag mint">✓ 已生效</span>' : ''}
          </div>
        </div>
      `
      : `<button type="button" class="btn btn-sm btn-ghost" data-action="open-custom" style="justify-self: start;">＋ 房主自定义内部梗词对</button>`
    : cfg.hasCustomWords
      ? '<div class="banner mint"><span>房主已设置本局「神秘自定义词对」</span></div>'
      : '';

  appEl.innerHTML = `
    ${state.disconnected ? '<div class="banner spy"><span>网络连接暂时中断，正在自动重连…</span></div>' : ''}
    <section class="card">
      <div class="lobby-top">
        <div class="form-stack">
          <div>
            <div class="muted small">把房间号或邀请链接发到微信群，好友点开即可入座</div>
            <div class="room-code-box" style="margin-top: 0.45rem;">
              <div>
                <div class="muted small">房间号</div>
                <div class="room-code-value">${esc(room.id)}</div>
              </div>
              <button type="button" class="btn btn-sm" data-copy-code="${esc(room.id)}">复制号码</button>
            </div>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-primary" data-copy-url="${esc(url)}">复制邀请链接</button>
            <button type="button" class="btn" data-action="open-invite">放大二维码</button>
            <button type="button" class="btn btn-ghost" data-action="leave-room" ${state.sending ? 'disabled' : ''}>退出房间</button>
          </div>
        </div>
        ${qr ? `<div class="qr-wrap">${qr}<span class="muted small">面对面微信扫码进房</span></div>` : ''}
      </div>
    </section>

    <section class="card">
      <h2 class="card-title">
        <span>玩家座位（${count} / 12 人）</span>
        <span class="muted small">${isOwner ? '满 3 人即可开局，可用 ↑↓ 排座' : '等待房主开局'}</span>
      </h2>
      <ul class="seat-list">${seatsHtml}</ul>
      ${count < 3 ? `<p class="muted small" style="margin: 0.7rem 0 0;">至少需要 3 名玩家才能开始，还差 <strong>${3 - count}</strong> 人。</p>` : ''}
    </section>

    <section class="card form-stack">
      <h2 class="card-title" style="margin-bottom: 0;">
        <span>玩法模式与词库配置</span>
        ${isOwner ? `<button type="button" class="btn btn-sm" data-action="config-recommend" ${state.sending ? 'disabled' : ''}>恢复推荐配置</button>` : '<span class="muted small">仅房主可调整</span>'}
      </h2>
      <div class="mode-switch">
        <button type="button" class="mode-option ${room.mode === 'full' ? 'active' : ''}" data-action="config-mode" data-mode="full" ${disabledAttr}>
          <strong>完整线上局</strong>
          <span>支持文字线索墙、秘密公投 PK 与白板绝境反猜</span>
        </button>
        <button type="button" class="mode-option ${room.mode === 'dealer' ? 'active' : ''}" data-action="config-mode" data-mode="dealer" ${disabledAttr}>
          <strong>面杀发词助手</strong>
          <span>发词防偷窥 + 房主手动标记淘汰与一键揭晓词底</span>
        </button>
      </div>

      <div class="home-grid">
        <div class="stepper-row">
          <div>
            <strong>卧底人数</strong>
            <div class="muted small">拿到相似卧底词</div>
          </div>
          <div class="stepper-ctrl">
            <button type="button" class="icon-btn" data-action="config-num" data-key="undercoverCount" data-delta="-1" ${!isOwner || cfg.undercoverCount <= 0 || state.sending ? 'disabled' : ''}>－</button>
            <span class="stepper-val">${cfg.undercoverCount}</span>
            <button type="button" class="icon-btn" data-action="config-num" data-key="undercoverCount" data-delta="1" ${!isOwner || cfg.undercoverCount >= 4 || state.sending ? 'disabled' : ''}>＋</button>
          </div>
        </div>
        <div class="stepper-row">
          <div>
            <strong>白板人数</strong>
            <div class="muted small">无词语，靠听描述伪装</div>
          </div>
          <div class="stepper-ctrl">
            <button type="button" class="icon-btn" data-action="config-num" data-key="blankCount" data-delta="-1" ${!isOwner || cfg.blankCount <= 0 || state.sending ? 'disabled' : ''}>－</button>
            <span class="stepper-val">${cfg.blankCount}</span>
            <button type="button" class="icon-btn" data-action="config-num" data-key="blankCount" data-delta="1" ${!isOwner || cfg.blankCount >= 2 || state.sending ? 'disabled' : ''}>＋</button>
          </div>
        </div>
      </div>

      ${
        cfg.blankCount > 0 && room.mode === 'full'
          ? `<div>
              <button type="button" class="chip ${cfg.allowBlankGuess ? 'on-blank' : ''}" data-action="toggle-blank-guess" ${disabledAttr}>
                ${cfg.allowBlankGuess ? '✓ 已开启' : '+ 开启'}：白板被投出局时可猜平民词绝境反杀
              </button>
            </div>`
          : ''
      }

      <div>
        <div class="muted small" style="margin-bottom: 0.45rem;">主题词库（共 ${WORD_PAIRS.length} 组精选词对）</div>
        <div class="chip-grid">${catChips}</div>
      </div>

      ${customSection}
      ${renderConfigSummary(count, cfg)}

      ${
        isOwner
          ? `<button type="button" class="btn btn-primary btn-block" data-action="start-game" ${canStart ? '' : 'disabled'}>
              ${count < 3 ? `还差 ${3 - count} 人即可开局` : room.configValid ? '开始发词！' : '请调整合法的人数配置'}
            </button>`
          : `<div class="banner"><span>准备就绪，等待房主发词开局…</span></div>`
      }
    </section>
  `;
}

function renderActionPanel(g, isOwner) {
  const me = g.self;
  const playerById = id => g.players.find(p => p.id === id);
  const selected = playerById(state.selectedTarget);

  if (g.phase === 'gameover') {
    const title =
      g.winner === 'civilian'
        ? '平民阵营获胜！'
        : g.winner === 'undercover'
          ? '卧底潜伏成功 · 卧底胜利！'
          : g.winner === 'blank'
            ? '白板绝境逆袭 · 白板独赢！'
            : '本局揭晓 · 词语与身份已亮明';
    const tone = g.winner === 'civilian' ? 'mint' : g.winner === 'undercover' ? 'spy' : g.winner === 'blank' ? 'blank' : 'amber';
    return `
      <section class="card action-box form-stack">
        <div class="banner ${tone}">
          <div>
            <strong style="font-size: 1.1rem;">${title}</strong>
            <div class="small" style="margin-top: 0.25rem;">${esc(g.winReason || g.lastEvent)}</div>
          </div>
        </div>
        <div class="word-pair-compare">
          <div class="word-pair-card civilian">
            <span class="tag mint">平民词</span>
            <strong>${esc(g.civilianWord)}</strong>
          </div>
          <div class="word-pair-card undercover">
            <span class="tag spy">卧底词</span>
            <strong>${esc(g.undercoverWord)}</strong>
          </div>
        </div>
        ${
          isOwner
            ? `<button type="button" class="btn btn-primary btn-block" data-action="reset-room" ${state.sending ? 'disabled' : ''}>返回大厅再来一局（自动换新词）</button>`
            : `<div class="muted small">等待房主点击返回大厅开启下一局。</div>`
        }
      </section>
    `;
  }

  if (g.phase === 'dealer') {
    return `
      <section class="card action-box form-stack">
        <h2 class="card-title" style="margin-bottom: 0;">面杀发词助手桌面</h2>
        <p class="muted small" style="margin: 0;">
          ${isOwner ? '大家线下面对面轮流发言投票；你可以直接点击下方玩家卡片标记「出局/恢复」，结束时点一键揭晓词底。' : '请查看上方自己的秘密词语参与发言，等待房主标记出局或最终揭晓词底。'}
        </p>
        ${
          isOwner
            ? `<button type="button" class="btn btn-primary btn-block" data-action="dealer-reveal" ${state.sending ? 'disabled' : ''}>游戏结束 · 揭晓词底与全员身份</button>`
            : ''
        }
      </section>
    `;
  }

  if (g.phase === 'describe') {
    const starter = playerById(g.startSpeakerId);
    const clueEntries = Object.entries(g.clues || {});
    const myClue = g.clues?.[me.id] || '';
    const clueHtml = clueEntries.length
      ? `<div class="clue-list">
          ${clueEntries
            .map(([pid, text]) => {
              const p = playerById(pid);
              return `<div class="clue-item"><span class="tag">${p?.seat}号 ${esc(p?.name)}</span><span>${esc(text)}</span></div>`;
            })
            .join('')}
        </div>`
      : `<div class="muted small">暂无文字线索（面对面或语音玩可直接口头描述，无需打字）。</div>`;

    return `
      <section class="card action-box form-stack">
        <h2 class="card-title" style="margin-bottom: 0;">
          <span>🗣️ 第 ${g.round} 轮 · 描述线索阶段</span>
          <span class="tag amber">建议 ${starter?.seat}号 ${esc(starter?.name)} 先发言</span>
        </h2>
        ${
          me.alive
            ? `<form class="clue-form" id="clue-form">
                <input id="clue-input" class="input" type="text" maxlength="60" placeholder="${myClue ? '修改本轮文字线索…' : '可选：输入一句文字描述线索（不含词中字）'}" value="${esc(state.clueDraft || myClue)}">
                <button type="submit" class="btn" ${state.sending ? 'disabled' : ''}>${myClue ? '更新' : '发送'}</button>
              </form>`
            : ''
        }
        ${clueHtml}
        ${
          isOwner
            ? `<button type="button" class="btn btn-amber btn-block" data-action="start-vote" ${state.sending ? 'disabled' : ''}>发言完毕 · 开启本轮投票</button>`
            : `<div class="muted small">等待房主开启本轮淘汰投票…</div>`
        }
      </section>
    `;
  }

  if (g.phase === 'vote' && g.vote) {
    const v = g.vote;
    const isPk = v.pk === 2;
    const pendingNames = g.players
      .filter(p => p.alive && !v.votedIds.includes(p.id))
      .map(p => `${p.seat}号${p.name}`)
      .join('、');
    const hostForceBtn = isOwner
      ? `<button type="button" class="btn btn-sm btn-ghost" data-action="force-vote" ${state.sending ? 'disabled' : ''}>强制提前结算</button>`
      : '';

    if (!v.canVote) {
      return `
        <section class="card action-box form-stack">
          <h2 class="card-title" style="margin-bottom: 0;">
            <span>🗳️ ${isPk ? 'PK 投票中' : '淘汰投票中'}（${v.votedIds.length}/${v.eligibleCount}）</span>
            ${hostForceBtn}
          </h2>
          <p class="muted small" style="margin: 0;">你已出局，等待存活玩家完成投票：${esc(pendingNames || '即将公布…')}</p>
        </section>
      `;
    }

    if (v.yourVote) {
      const t = playerById(v.yourVote);
      return `
        <section class="card action-box form-stack">
          <h2 class="card-title" style="margin-bottom: 0;">
            <span>🗳️ 你已完成投票（${v.votedIds.length}/${v.eligibleCount}）</span>
            ${hostForceBtn}
          </h2>
          <div class="banner"><span>你投给了 <strong>${t?.seat}号 ${esc(t?.name)}</strong>，等待其余玩家：${esc(pendingNames || '即将亮票…')}</span></div>
        </section>
      `;
    }

    const canVoteTarget = selected && v.candidates.includes(selected.id) && (selected.id !== me.id || v.candidates.length === 1);
    return `
      <section class="card action-box form-stack">
        <h2 class="card-title" style="margin-bottom: 0;">
          <span>🗳️ ${isPk ? 'PK 投票 · 请二选一淘汰' : '投票揪出卧底'}</span>
          <span class="tag amber">${v.votedIds.length} / ${v.eligibleCount} 已投</span>
        </h2>
        <p class="muted small" style="margin: 0;">点击下方一位怀疑对象（不能投自己），点击按钮确认投票。</p>
        <button type="button" class="btn btn-spy btn-block" data-action="submit-vote" ${!canVoteTarget || state.sending ? 'disabled' : ''}>
          ${canVoteTarget ? `投票淘汰 ${selected.seat}号 ${esc(selected.name)}` : '请先点击下方玩家卡片'}
        </button>
        ${hostForceBtn ? `<div class="btn-row" style="justify-content: flex-end;">${hostForceBtn}</div>` : ''}
      </section>
    `;
  }

  if (g.phase === 'blank_guess' && g.blankGuessPending) {
    const bp = playerById(g.blankGuessPending.playerId);
    if (g.blankGuessPending.isYou) {
      return `
        <section class="card action-box form-stack">
          <h2 class="card-title" style="margin-bottom: 0;">
            <span>🎭 白板绝境反猜！</span>
            <span class="tag blank">猜中即独赢</span>
          </h2>
          <p class="muted small" style="margin: 0;">你被投出局，但还有最后一次机会猜出本局<strong>平民词</strong>！精准命中直接反杀获胜。</p>
          <form class="form-stack" id="blank-guess-form">
            <input id="blank-guess-input" class="input" type="text" maxlength="30" placeholder="输入你猜测的平民词…" value="${esc(state.guessDraft)}" required>
            <div class="btn-row-2">
              <button type="submit" class="btn btn-blank" ${state.sending ? 'disabled' : ''}>提交反猜平民词</button>
              <button type="button" class="btn" data-action="blank-skip" ${state.sending ? 'disabled' : ''}>放弃猜词</button>
            </div>
          </form>
        </section>
      `;
    }
    return `
      <section class="card action-box">
        <h2 class="card-title" style="margin-bottom: 0.35rem;">🎭 白板绝境反猜中…</h2>
        <p class="muted" style="margin: 0;"><strong>${bp?.seat}号 ${esc(bp?.name)}</strong> 是白板！正在尝试猜测平民词反杀，屏息等待结果…</p>
      </section>
    `;
  }

  return '';
}

function renderPlayersGrid(g, isOwner) {
  const me = g.self;
  const pickVote = g.phase === 'vote' && g.vote?.canVote && !g.vote.yourVote;
  const dealerPick = g.phase === 'dealer' && isOwner;

  const tiles = g.players
    .map(p => {
      let selectable = false;
      if (pickVote && g.vote.candidates.includes(p.id) && (p.id !== me.id || g.vote.candidates.length === 1)) {
        selectable = true;
      } else if (dealerPick) {
        selectable = true;
      }

      const selected = pickVote && state.selectedTarget === p.id;
      const revealedCls = g.isGameOver && p.role ? `revealed-${p.role}` : '';
      const cls = [
        'player-tile',
        !p.alive ? 'dead' : '',
        selectable ? 'selectable' : '',
        selected ? 'selected' : '',
        revealedCls,
      ]
        .filter(Boolean)
        .join(' ');

      const badges = [];
      if (p.id === me.id) badges.push('<span class="tag">你</span>');
      if (p.id === g.startSpeakerId && g.phase === 'describe') badges.push('<span class="tag amber">先发言</span>');
      if (!p.alive) badges.push(`<span class="tag">已出局(R${p.eliminatedRound ?? ''})</span>`);
      else badges.push('<span class="tag mint">存活</span>');
      if (g.vote && g.vote.votedIds.includes(p.id) && !g.isGameOver) badges.push('<span class="tag">已投✓</span>');
      if (p.role && (g.isGameOver || p.role === 'blank')) {
        const tone = p.role === 'civilian' ? 'mint' : p.role === 'undercover' ? 'spy' : 'blank';
        badges.push(`<span class="tag ${tone}">${ROLE_LABELS[p.role]}${g.isGameOver && p.word ? ` · ${esc(p.word)}` : ''}</span>`);
      }

      const clickAttr = pickVote
        ? `data-action="pick-target" data-id="${esc(p.id)}"`
        : dealerPick
          ? `data-action="dealer-toggle" data-id="${esc(p.id)}"`
          : '';
      const tag = selectable ? 'button' : 'div';
      const typeAttr = selectable ? 'type="button"' : '';

      return `
        <${tag} ${typeAttr} class="${cls}" ${clickAttr}>
          <div class="player-head">
            <span class="seat-num">${p.seat}</span>
            <strong class="seat-name" style="flex:1;">${esc(p.name)}</strong>
          </div>
          <div class="player-badges">${badges.join('')}</div>
        </${tag}>
      `;
    })
    .join('');

  return `
    <section class="card">
      <h2 class="card-title">
        <span>圆桌玩家</span>
        <span class="muted small">
          ${pickVote ? '点击卡片选择要投票的玩家' : dealerPick ? '房主点击卡片可标记出局/恢复' : '按顺时针座位排列'}
        </span>
      </h2>
      <div class="players-grid">${tiles}</div>
    </section>
  `;
}

function renderHistory(g) {
  const playerLabel = id => {
    const p = g.players.find(x => x.id === id);
    return p ? `${p.seat}号 ${p.name}` : id;
  };

  const votesHtml =
    g.voteHistory && g.voteHistory.length
      ? `
        <section class="card">
          <h2 class="card-title"><span>历史投票记录</span></h2>
          <div class="table-scroll">
            <table class="history-table">
              <thead><tr><th>轮次</th><th>结果</th><th>投票明细</th></tr></thead>
              <tbody>
                ${g.voteHistory
                  .slice()
                  .reverse()
                  .map(v => {
                    const detail = Object.entries(v.votes)
                      .map(([voterId, targetId]) => `${playerLabel(voterId)}→${playerLabel(targetId)}`)
                      .join('，');
                    const res = v.topIds.length === 0
                      ? '无人得票'
                      : v.topIds.length > 1
                        ? `平票(${v.topIds.map(playerLabel).join('/')})`
                        : `${playerLabel(v.topIds[0])} (${v.maxVotes}票)`;
                    return `<tr><td>R${v.round}${v.pk === 2 ? ' PK' : ''}</td><td><strong>${esc(res)}</strong></td><td>${esc(detail)}</td></tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </section>
      `
      : '';

  const cluesHtml =
    g.clueHistory && g.clueHistory.length
      ? `
        <section class="card">
          <h2 class="card-title"><span>历史文字线索墙</span></h2>
          <div class="clue-list">
            ${g.clueHistory
              .slice()
              .reverse()
              .map(
                r =>
                  `<div class="clue-item" style="flex-direction:column; gap:0.3rem;">
                    <span class="tag amber">第 ${r.round} 轮</span>
                    <div class="small">${r.clues.map(c => `<strong>${esc(playerLabel(c.playerId))}</strong>：${esc(c.text)}`).join('<br>')}</div>
                  </div>`,
              )
              .join('')}
          </div>
        </section>
      `
      : '';

  return votesHtml + cluesHtml;
}

function renderGame() {
  const room = state.room;
  const g = room.state;
  const isOwner = room.you === room.owner;
  const aliveCount = g.players.filter(p => p.alive).length;

  appEl.innerHTML = `
    ${state.disconnected ? '<div class="banner spy"><span>网络连接暂时中断，正在自动重连…</span></div>' : ''}
    <section class="card form-stack">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem;">
        <strong style="font-size:1.1rem;">第 ${g.round} 轮 · ${g.isGameOver ? '本局复盘' : g.mode === 'dealer' ? '面杀发词助手' : g.phase === 'vote' ? '放逐投票' : g.phase === 'blank_guess' ? '白板反猜' : '描述发言'}</strong>
        <div class="btn-row">
          <span class="tag mint">存活 ${aliveCount} / ${g.players.length}</span>
          <span class="tag">${g.config.undercoverCount} 卧底${g.config.blankCount ? ` · ${g.config.blankCount} 白板` : ''}</span>
        </div>
      </div>
      <div class="banner mint"><span>${esc(g.lastEvent)}</span></div>
    </section>
    ${renderSecretWordCard(g)}
    ${renderActionPanel(g, isOwner)}
    ${renderPlayersGrid(g, isOwner)}
    ${renderHistory(g)}
    ${
      isOwner && !g.isGameOver
        ? `<div class="btn-row" style="justify-content: flex-end;">
            <button type="button" class="btn btn-sm btn-ghost" data-action="confirm-reset">房主重置返回大厅</button>
          </div>`
        : ''
    }
  `;
}

// --- Offline Pass-and-Play Dealer ---
function renderPassPlay() {
  const pass = state.pass;
  if (pass.step === 'setup') {
    const count = pass.names.length;
    const cfg = pass.config;
    const check = validateConfig(count, cfg);
    const inputs = pass.names
      .map(
        (name, i) => `
          <div class="seat-item">
            <span class="seat-num">${i + 1}</span>
            <input class="input" style="min-height: 36px; padding: 0.35rem 0.65rem;" type="text" maxlength="16" value="${esc(name)}" data-pass-name="${i}">
          </div>
        `,
      )
      .join('');
    const catChips = Object.values(CATEGORIES)
      .map(c => `<button type="button" class="chip ${cfg.category === c.id ? 'on' : ''}" data-action="pass-cat" data-cat="${c.id}">${esc(c.name)}</button>`)
      .join('');

    appEl.innerHTML = `
      <div class="btn-row">
        <button type="button" class="btn btn-sm" data-action="go-home">← 返回首页</button>
      </div>
      <section class="card form-stack">
        <h2 class="card-title" style="margin-bottom: 0;">
          <span>单机传阅发词器（${count} 人）</span>
          <div class="btn-row">
            <button type="button" class="btn btn-sm" data-action="pass-count" data-delta="-1" ${count <= 3 ? 'disabled' : ''}>－ 减人</button>
            <button type="button" class="btn btn-sm" data-action="pass-count" data-delta="1" ${count >= 12 ? 'disabled' : ''}>＋ 加人</button>
          </div>
        </h2>
        <div class="seat-list">${inputs}</div>
        <div class="home-grid">
          <div class="stepper-row">
            <strong>卧底人数</strong>
            <div class="stepper-ctrl">
              <button type="button" class="icon-btn" data-action="pass-num" data-key="undercoverCount" data-delta="-1" ${cfg.undercoverCount <= 0 ? 'disabled' : ''}>－</button>
              <span class="stepper-val">${cfg.undercoverCount}</span>
              <button type="button" class="icon-btn" data-action="pass-num" data-key="undercoverCount" data-delta="1" ${cfg.undercoverCount >= 4 ? 'disabled' : ''}>＋</button>
            </div>
          </div>
          <div class="stepper-row">
            <strong>白板人数</strong>
            <div class="stepper-ctrl">
              <button type="button" class="icon-btn" data-action="pass-num" data-key="blankCount" data-delta="-1" ${cfg.blankCount <= 0 ? 'disabled' : ''}>－</button>
              <span class="stepper-val">${cfg.blankCount}</span>
              <button type="button" class="icon-btn" data-action="pass-num" data-key="blankCount" data-delta="1" ${cfg.blankCount >= 2 ? 'disabled' : ''}>＋</button>
            </div>
          </div>
        </div>
        <div class="chip-grid">${catChips}</div>
        ${renderConfigSummary(count, cfg)}
        <button type="button" class="btn btn-primary btn-block" data-action="pass-deal" ${check.error ? 'disabled' : ''}>抽词并开始轮流看词</button>
      </section>
    `;
    return;
  }

  const g = pass.game;
  const cur = g.players[pass.cursor];

  if (pass.step === 'cover') {
    appEl.innerHTML = `
      <section class="card pass-stage">
        <span class="tag amber">传阅发词 · ${pass.cursor + 1} / ${g.players.length}</span>
        <h2>请将手机交给「${cur.seat} 号 · ${esc(cur.name)}」</h2>
        <p class="muted">确认周围无人看屏幕后，点击下方按钮查看你的词语。</p>
        <button type="button" class="btn btn-primary" data-action="pass-show">我是 ${esc(cur.name)}，查看词语</button>
      </section>
    `;
    return;
  }

  if (pass.step === 'reveal') {
    const view = viewForPlayer(g, cur.id);
    const me = view.self;
    const isLast = pass.cursor === g.players.length - 1;
    appEl.innerHTML = `
      <section class="card pass-stage">
        <div class="pass-card word-reveal-box ${me.isBlank ? 'is-blank' : ''}" style="margin-top: 0;">
          <span class="tag ${me.isBlank ? 'blank' : 'mint'}" style="justify-self: center;">${me.isBlank ? '白板身份' : '你的秘密词语'}</span>
          <div class="word-big">${me.isBlank ? '（无词语）' : esc(me.word)}</div>
          <div class="muted small">${me.isBlank ? '你是白板，请认真听别人描述猜测平民词！' : '记住你的词，不要让别人看到哦。'}</div>
        </div>
        <button type="button" class="btn btn-primary" data-action="pass-next">
          ${isLast ? '记住词语 · 开始发言' : '我已记住 · 隐藏并传给下一位'}
        </button>
      </section>
    `;
    return;
  }

  const starter = g.players.find(p => p.id === g.startSpeakerId);
  const tiles = g.players
    .map(p => {
      const cls = pass.revealedAll ? `player-tile revealed-${p.role}` : 'player-tile';
      const tone = p.role === 'civilian' ? 'mint' : p.role === 'undercover' ? 'spy' : 'blank';
      return `
        <div class="${cls}">
          <div class="player-head">
            <span class="seat-num">${p.seat}</span>
            <strong class="seat-name" style="flex:1;">${esc(p.name)}</strong>
          </div>
          <div class="player-badges">
            ${p.id === starter?.id ? '<span class="tag amber">建议先发言</span>' : ''}
            ${pass.revealedAll ? `<span class="tag ${tone}">${ROLE_LABELS[p.role]}${p.word ? ` · ${esc(p.word)}` : ''}</span>` : '<span class="tag">词语保密中</span>'}
          </div>
        </div>
      `;
    })
    .join('');

  appEl.innerHTML = `
    <section class="card form-stack">
      <div class="card-title" style="margin-bottom: 0;">
        <span>发词完成 · 聚会桌游板</span>
        <span class="tag amber">${g.players.length} 人局</span>
      </div>
      ${
        pass.revealedAll
          ? `<div class="word-pair-compare">
              <div class="word-pair-card civilian"><span class="tag mint">平民词</span><strong>${esc(g.civilianWord)}</strong></div>
              <div class="word-pair-card undercover"><span class="tag spy">卧底词</span><strong>${esc(g.undercoverWord)}</strong></div>
            </div>`
          : `<div class="banner mint"><span>全员已看词完毕！建议从 <strong>${starter?.seat}号 ${esc(starter?.name)}</strong> 开始顺时针描述。</span></div>`
      }
      <div class="players-grid">${tiles}</div>
      <div class="btn-row">
        ${!pass.revealedAll ? '<button type="button" class="btn btn-spy" data-action="pass-reveal-all">游戏结束 · 揭晓词底与身份</button>' : ''}
        <button type="button" class="btn btn-primary" data-action="pass-deal">原班人马换新词再来一局</button>
        <button type="button" class="btn" data-action="pass-back-setup">修改人数 / 词库</button>
        <button type="button" class="btn btn-ghost" data-action="go-home">返回首页</button>
      </div>
    </section>
  `;
}

function render() {
  renderTopbar();
  if (state.screen === 'lobby' && state.room) renderLobby();
  else if (state.screen === 'game' && state.room?.state) renderGame();
  else if (state.screen === 'passplay') renderPassPlay();
  else renderHome();
}

// --- Events ---
brandHomeBtn.addEventListener('click', () => {
  if (state.room) { openInviteModal(); return; }
  state.screen = 'home';
  render();
});

topbarRoomBtn.addEventListener('click', openInviteModal);
statsBtn.addEventListener('click', () => { void openStatsModal(); });
rulesBtn.addEventListener('click', openRulesModal);

modalEl.addEventListener('click', event => {
  if (event.target === modalEl || event.target.closest('[data-modal-close]')) { modalEl.close(); return; }
  const tabBtn = event.target.closest('[data-modal-tab]');
  if (tabBtn) { void openStatsModal(tabBtn.dataset.modalTab); return; }
  const matchBtn = event.target.closest('[data-match-id]');
  if (matchBtn) { void openMatchDetail(matchBtn.dataset.matchId); return; }
  if (event.target.closest('[data-copy-match]') && activeMatchDetail) {
    void copyText(buildUndercoverCopyText(activeMatchDetail), '战报已复制，去微信群粘贴复盘吧');
    return;
  }
  const copyCode = event.target.closest('[data-copy-code]');
  if (copyCode) void copyText(copyCode.dataset.copyCode, '已复制房间号');
  const copyUrl = event.target.closest('[data-copy-url]');
  if (copyUrl) void copyText(copyUrl.dataset.copyUrl, '已复制邀请链接，去微信群粘贴吧');
});

document.addEventListener('input', event => {
  const passInput = event.target.closest('[data-pass-name]');
  if (passInput) {
    const idx = Number(passInput.dataset.passName);
    if (!Number.isNaN(idx)) state.pass.names[idx] = passInput.value;
    return;
  }
  const id = event.target.id;
  if (id === 'create-name' || id === 'join-name') state.nickname = event.target.value;
  else if (id === 'join-code') state.requestedRoom = normalizeCode(event.target.value);
  else if (id === 'clue-input') state.clueDraft = event.target.value;
  else if (id === 'blank-guess-input') state.guessDraft = event.target.value;
  else if (id === 'custom-civ') state.customCiv = event.target.value;
  else if (id === 'custom-spy') state.customSpy = event.target.value;
});

document.addEventListener('submit', async event => {
  const form = event.target;
  if (form.id === 'clue-form') {
    event.preventDefault();
    const text = state.clueDraft.trim();
    if (!text) return;
    await postRoom('action', { action: { type: 'SUBMIT_CLUE', text } });
    state.clueDraft = '';
    showToast('文字线索已发送');
    return;
  }
  if (form.id === 'blank-guess-form') {
    event.preventDefault();
    const guess = state.guessDraft.trim();
    if (!guess) { showToast('请输入你猜测的平民词。', true); return; }
    await postRoom('action', { action: { type: 'BLANK_GUESS', guess } });
    return;
  }
  if (form.id !== 'create-form' && form.id !== 'join-form') return;
  event.preventDefault();
  if (state.sending) return;

  const fd = new FormData(form);
  const name = String(fd.get('name') ?? '').trim();
  if (!name) { showToast('请填写你的昵称。', true); return; }
  state.nickname = name;
  saveString(NICK_KEY, name);

  const isJoin = form.id === 'join-form';
  const code = isJoin ? normalizeCode(fd.get('room')) : '';
  if (isJoin && !ROOM_CODE_RE.test(code)) { showToast('请输入正确的 6 位房间号。', true); return; }

  state.sending = true;
  render();
  try {
    const existingToken = isJoin ? getRoomToken(code) : '';
    const data = isJoin
      ? await apiRequest(`/api/rooms/${code}/join`, { name }, existingToken)
      : await apiRequest('/api/rooms', { name, mode: state.createMode });
    state.token = data.token;
    state.requestedRoom = '';
    saveRoomSession(data.room.id, data.token);
    setUrlRoom(data.room.id);
    applyRoomSnapshot(data.room);
    schedulePoll();
  } catch (err) {
    showToast(err.message || '连接房间失败，请重试。', true);
  } finally {
    state.sending = false;
    render();
  }
});

document.addEventListener('click', async event => {
  const copyCode = event.target.closest('[data-copy-code]');
  if (copyCode && !modalEl.contains(copyCode)) { void copyText(copyCode.dataset.copyCode, '已复制房间号'); return; }
  const copyUrl = event.target.closest('[data-copy-url]');
  if (copyUrl && !modalEl.contains(copyUrl)) { void copyText(copyUrl.dataset.copyUrl, '已复制邀请链接，去微信群粘贴吧'); return; }

  const btn = event.target.closest('[data-action]');
  if (!btn || btn.disabled) return;
  const action = btn.dataset.action;

  switch (action) {
    case 'pick-create-mode': state.createMode = btn.dataset.mode === 'dealer' ? 'dealer' : 'full'; render(); break;
    case 'resume-room': {
      const ok = await tryResumeRoom(btn.dataset.code);
      if (!ok) { clearRoomSession(); showToast('上次房间已过期或结束。', true); render(); }
      break;
    }
    case 'open-invite': openInviteModal(); break;
    case 'go-home': state.screen = 'home'; render(); break;
    case 'open-passplay': state.screen = 'passplay'; state.pass.step = 'setup'; render(); break;
    case 'leave-room': await postRoom('leave', {}); break;
    case 'reorder': await postRoom('reorder', { memberId: btn.dataset.id, direction: btn.dataset.dir }); break;
    case 'kick': await postRoom('kick', { memberId: btn.dataset.id }); break;
    case 'config-mode': await postRoom('config', { mode: btn.dataset.mode }); break;
    case 'config-recommend':
      state.customOpen = false;
      state.customCiv = '';
      state.customSpy = '';
      await postRoom('config', { useRecommended: true });
      break;
    case 'config-num': {
      const key = btn.dataset.key;
      const cur = Number(state.room?.config?.[key] ?? 0);
      await postRoom('config', { config: { [key]: Math.max(0, cur + Number(btn.dataset.delta)) } });
      break;
    }
    case 'toggle-blank-guess':
      await postRoom('config', { config: { allowBlankGuess: !state.room?.config?.allowBlankGuess } });
      break;
    case 'config-cat':
      state.customOpen = false;
      await postRoom('config', { config: { category: btn.dataset.cat, customWords: null } });
      break;
    case 'open-custom': state.customOpen = true; render(); break;
    case 'clear-custom':
      state.customOpen = false;
      state.customCiv = '';
      state.customSpy = '';
      await postRoom('config', { config: { customWords: null } });
      break;
    case 'save-custom': {
      const c = state.customCiv.trim();
      const u = state.customSpy.trim();
      if (!c || !u) { showToast('请把平民词和卧底词都填写完整。', true); return; }
      if (c === u) { showToast('平民词和卧底词不能相同。', true); return; }
      await postRoom('config', { config: { customWords: { civilian: c, undercover: u } } });
      showToast('本局自定义词对已保存');
      break;
    }
    case 'start-game':
      state.secretVisible = false;
      state.customOpen = false;
      state.customCiv = '';
      state.customSpy = '';
      await postRoom('start', {});
      break;
    case 'reset-room':
      state.secretVisible = false;
      await postRoom('reset', {});
      break;
    case 'confirm-reset':
      if (window.confirm('确定要结束当前对局并返回房间大厅吗？')) {
        state.secretVisible = false;
        await postRoom('reset', {});
      }
      break;
    case 'toggle-secret': state.secretVisible = !state.secretVisible; render(); break;
    case 'pick-target':
      state.selectedTarget = state.selectedTarget === btn.dataset.id ? '' : btn.dataset.id;
      render();
      break;
    case 'start-vote': await postRoom('action', { action: { type: 'START_VOTE' } }); break;
    case 'submit-vote': await postRoom('action', { action: { type: 'VOTE', targetId: state.selectedTarget } }); break;
    case 'force-vote':
      if (window.confirm('确定提前结算本轮投票？')) {
        await postRoom('action', { action: { type: 'FORCE_FINISH_VOTE' } });
      }
      break;
    case 'blank-skip': await postRoom('action', { action: { type: 'BLANK_SKIP_GUESS' } }); break;
    case 'dealer-toggle': await postRoom('action', { action: { type: 'DEALER_TOGGLE_ALIVE', targetId: btn.dataset.id } }); break;
    case 'dealer-reveal':
      if (window.confirm('确定结束本局并揭晓平民词、卧底词与全员身份吗？')) {
        await postRoom('action', { action: { type: 'DEALER_REVEAL' } });
      }
      break;

    // --- Pass-and-play ---
    case 'pass-count': {
      const delta = Number(btn.dataset.delta);
      const nextLen = Math.max(3, Math.min(12, state.pass.names.length + delta));
      while (state.pass.names.length < nextLen) state.pass.names.push(`${state.pass.names.length + 1}号玩家`);
      state.pass.names.length = nextLen;
      if (!state.pass.customConfig) state.pass.config = defaultConfigForCount(nextLen);
      render();
      break;
    }
    case 'pass-num': {
      const key = btn.dataset.key;
      state.pass.customConfig = true;
      state.pass.config[key] = Math.max(0, (state.pass.config[key] || 0) + Number(btn.dataset.delta));
      render();
      break;
    }
    case 'pass-cat': state.pass.config.category = btn.dataset.cat; render(); break;
    case 'pass-deal': {
      const players = state.pass.names.map((raw, i) => ({
        id: 'local-' + (i + 1),
        name: String(raw || '').trim() || `${i + 1}号玩家`,
      }));
      try {
        state.pass.game = createGame({
          players,
          config: state.pass.config,
          mode: 'dealer',
          usedPairIds: state.pass.usedPairIds,
        });
        if (state.pass.game.pairId) state.pass.usedPairIds.push(state.pass.game.pairId);
        state.pass.cursor = 0;
        state.pass.revealedAll = false;
        state.pass.step = 'cover';
        if (state.onlineAvailable) {
          void apiRequest('/api/stats/offline', { playerCount: players.length }).catch(() => {});
        }
        render();
      } catch (err) {
        showToast(err.message || '抽词失败，请检查配置。', true);
      }
      break;
    }
    case 'pass-show': state.pass.step = 'reveal'; render(); break;
    case 'pass-next':
      if (state.pass.cursor + 1 < state.pass.game.players.length) {
        state.pass.cursor += 1;
        state.pass.step = 'cover';
      } else {
        state.pass.step = 'board';
      }
      render();
      break;
    case 'pass-reveal-all':
      if (window.confirm('确定揭晓词底与全部身份吗？')) { state.pass.revealedAll = true; render(); }
      break;
    case 'pass-back-setup': state.pass.step = 'setup'; render(); break;
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.room) void pollRoom();
});

async function init() {
  const params = new URLSearchParams(location.search);
  const urlCode = normalizeCode(params.get('room'));
  const wantStats = params.get('stats') === '1';
  const wantHistory = params.get('history') === '1';
  if (ROOM_CODE_RE.test(urlCode)) state.requestedRoom = urlCode;
  render();
  await checkServerHealth();
  if (state.onlineAvailable && state.requestedRoom) {
    const resumed = await tryResumeRoom(state.requestedRoom);
    if (resumed) return;
  }
  if (state.screen === 'home') render();
  if (state.onlineAvailable && (wantHistory || wantStats)) {
    void openStatsModal(wantHistory ? 'history' : 'stats');
  }
}

void init();
