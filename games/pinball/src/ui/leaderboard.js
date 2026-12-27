/**
 * アーケード 3 文字イニシャル共有ランキングクライアント & 名前入力モーダル。
 * - `/api/v1/pinball/scores` を利用し、通信エラーや 401 の場合は localStorage へ自動フォールバック。
 * - すべてのテキスト表示は textContent を使い、XSS を防ぐ。
 */

const LOCAL_SCORES_KEY = 'pinball_local_scores_v1';
const LAST_INITIALS_KEY = 'pinball_last_initials_v1';
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const API_URL = '/api/v1/pinball/scores';

function loadLocalScores() {
  try {
    const raw = localStorage.getItem(LOCAL_SCORES_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveLocalScores(list) {
  try {
    localStorage.setItem(LOCAL_SCORES_KEY, JSON.stringify(list.slice(0, 50)));
  } catch {
    // ignore
  }
}

function loadLastInitials() {
  try {
    const raw = (localStorage.getItem(LAST_INITIALS_KEY) || 'ACE').toUpperCase();
    if (/^[A-Z]{3}$/.test(raw)) return raw;
  } catch {
    // ignore
  }
  return 'ACE';
}

function saveLastInitials(str) {
  try {
    localStorage.setItem(LAST_INITIALS_KEY, str);
  } catch {
    // ignore
  }
}

function rankLocalList(list) {
  const sorted = list
    .slice()
    .sort((a, b) => b.score - a.score || (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id ?? 0) - (b.id ?? 0));
  return sorted.map((item, idx) => ({ ...item, rank: idx + 1 }));
}

export function createLeaderboard({ onChange, onModalVisibilityChange, onPlayAgain }) {
  let scores = [];
  let source = 'online'; // 'online' | 'local'
  let highlightedId = null;
  let lastResult = null;
  let drumIndex = 0;
  let chars = loadLastInitials().split('');
  let submitting = false;

  const entryModal = document.getElementById('initials-modal');
  const entryScore = document.getElementById('initials-score');
  const entryMeta = document.getElementById('initials-meta');
  const entryError = document.getElementById('initials-error');
  const submitBtn = document.getElementById('initials-submit-btn');
  const skipBtn = document.getElementById('initials-skip-btn');
  const drumBoxes = [
    document.getElementById('drum-0'),
    document.getElementById('drum-1'),
    document.getElementById('drum-2'),
  ];

  const boardModal = document.getElementById('leaderboard-modal');
  const boardBody = document.getElementById('leaderboard-tbody');
  const boardSource = document.getElementById('leaderboard-modal-source');
  const boardNotice = document.getElementById('leaderboard-notice');
  const boardCloseBtn = document.getElementById('leaderboard-close-btn');
  const boardReplayBtn = document.getElementById('leaderboard-replay-btn');

  function notifyModalState() {
    onModalVisibilityChange?.(isAnyOpen());
  }

  function isAnyOpen() {
    const helpModal = document.getElementById('help-modal');
    return (
      (entryModal && !entryModal.hidden) ||
      (boardModal && !boardModal.hidden) ||
      (helpModal && !helpModal.hidden)
    );
  }

  function updateDrums() {
    for (let i = 0; i < 3; i++) {
      const box = drumBoxes[i];
      if (!box) continue;
      box.dataset.active = i === drumIndex ? 'true' : 'false';
      const ch = box.querySelector('.drum-char');
      if (ch) ch.textContent = chars[i];
    }
  }

  function stepDrum(pos, delta) {
    const cur = ALPHABET.indexOf(chars[pos]);
    const next = (cur + delta + ALPHABET.length) % ALPHABET.length;
    chars[pos] = ALPHABET[next];
    drumIndex = pos;
    updateDrums();
  }

  // ドラムの▲▼ボタンと枠クリック
  for (let i = 0; i < 3; i++) {
    const box = drumBoxes[i];
    if (!box) continue;
    box.addEventListener('click', (e) => {
      const action = e.target.closest('button')?.dataset.dir;
      if (action === 'up') stepDrum(i, 1);
      else if (action === 'down') stepDrum(i, -1);
      else {
        drumIndex = i;
        updateDrums();
      }
    });
  }

  function onEntryKeyDown(e) {
    if (!entryModal || entryModal.hidden || submitting) return;
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      stepDrum(drumIndex, 1);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      stepDrum(drumIndex, -1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      drumIndex = (drumIndex + 2) % 3;
      updateDrums();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      drumIndex = (drumIndex + 1) % 3;
      updateDrums();
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      if (drumIndex > 0) drumIndex -= 1;
      updateDrums();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      submitInitials();
    } else if (/^[a-zA-Z]$/.test(e.key)) {
      e.preventDefault();
      chars[drumIndex] = e.key.toUpperCase();
      if (drumIndex < 2) drumIndex += 1;
      updateDrums();
    }
  }
  window.addEventListener('keydown', onEntryKeyDown);

  async function fetchScores() {
    try {
      const res = await fetch(`${API_URL}?limit=20`, { credentials: 'include' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data.scores)) throw new Error('invalid payload');
      scores = data.scores;
      source = 'online';
    } catch {
      scores = rankLocalList(loadLocalScores()).slice(0, 20);
      source = 'local';
    }
    onChange?.(scores, source);
    renderBoardTable();
    return { scores, source };
  }

  async function submitInitials() {
    if (!lastResult || submitting) return;
    const initials = chars.join('').toUpperCase();
    if (!/^[A-Z]{3}$/.test(initials)) {
      if (entryError) entryError.textContent = 'アルファベット3文字を入力してください';
      return;
    }
    submitting = true;
    if (submitBtn) submitBtn.disabled = true;
    if (entryError) entryError.textContent = '';
    saveLastInitials(initials);

    const payload = {
      initials,
      score: Math.max(1, Math.round(lastResult.score)),
      rankLevel: lastResult.rankLevel,
      missionsCompleted: lastResult.missionsCompleted,
      playDurationSec: Math.max(1, Math.round(lastResult.playDurationSec)),
    };

    let notice = '';
    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.status === 400 || res.status === 429) {
        const errData = await res.json().catch(() => ({}));
        if (entryError) entryError.textContent = errData.message || '登録できませんでした';
        submitting = false;
        if (submitBtn) submitBtn.disabled = false;
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      highlightedId = data.entry?.id ?? null;
      source = 'online';
      notice = data.isTop20
        ? `ランキング ${data.entry.rank} 位にランクインしました！`
        : `${data.entry.rank} 位として記録されました`;
      await fetchScores();
    } catch {
      // ローカル保存へフォールバック
      const list = loadLocalScores();
      const id = Date.now();
      const entry = {
        id,
        initials: payload.initials,
        score: payload.score,
        rankLevel: payload.rankLevel,
        missionsCompleted: payload.missionsCompleted,
        playDurationSec: payload.playDurationSec,
        createdAt: Math.floor(Date.now() / 1000),
      };
      list.push(entry);
      const ranked = rankLocalList(list);
      saveLocalScores(ranked);
      scores = ranked.slice(0, 20);
      source = 'local';
      highlightedId = id;
      const myEntry = ranked.find((r) => r.id === id);
      notice = `ローカル記録 ${myEntry ? myEntry.rank : '-'} 位として保存しました（オフライン / 未認証）`;
      onChange?.(scores, source);
      renderBoardTable();
    }

    submitting = false;
    if (submitBtn) submitBtn.disabled = false;
    if (entryModal) entryModal.hidden = true;
    openBoard(notice, true);
  }

  function openEntryModal(result) {
    lastResult = result;
    chars = loadLastInitials().split('');
    drumIndex = 0;
    if (entryScore) entryScore.textContent = Math.round(result.score).toLocaleString('en-US');
    if (entryMeta) {
      entryMeta.textContent = `${result.rankName}  •  MISSIONS: ${result.missionsCompleted}`;
    }
    if (entryError) entryError.textContent = '';
    updateDrums();
    if (entryModal) entryModal.hidden = false;
    notifyModalState();
  }

  function renderBoardTable() {
    if (boardSource) {
      boardSource.textContent = source === 'online' ? 'ONLINE RANKING' : 'LOCAL RANKING';
      boardSource.dataset.source = source;
    }
    if (!boardBody) return;
    boardBody.replaceChildren();
    if (scores.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'board-empty';
      td.textContent = 'まだハイスコアがありません。最初の記録を残そう！';
      tr.appendChild(td);
      boardBody.appendChild(tr);
      return;
    }
    for (const row of scores) {
      const tr = document.createElement('tr');
      if (highlightedId !== null && row.id === highlightedId) tr.className = 'is-highlight';
      const cells = [
        `${row.rank}`,
        row.initials,
        Math.round(row.score).toLocaleString('en-US'),
        `R${row.rankLevel}`,
        `${row.missionsCompleted}`,
      ];
      cells.forEach((text, i) => {
        const td = document.createElement('td');
        td.textContent = text;
        if (i === 1) td.className = 'col-initials';
        if (i === 2) td.className = 'col-score';
        tr.appendChild(td);
      });
      boardBody.appendChild(tr);
    }
  }

  function openBoard(noticeText = '', showReplay = false) {
    renderBoardTable();
    if (boardNotice) {
      boardNotice.textContent = noticeText;
      boardNotice.hidden = !noticeText;
    }
    if (boardReplayBtn) boardReplayBtn.hidden = !showReplay;
    if (boardModal) boardModal.hidden = false;
    notifyModalState();
  }

  function closeBoard() {
    if (boardModal) boardModal.hidden = true;
    notifyModalState();
  }

  submitBtn?.addEventListener('click', submitInitials);
  skipBtn?.addEventListener('click', () => {
    if (entryModal) entryModal.hidden = true;
    openBoard('', true);
  });
  boardCloseBtn?.addEventListener('click', closeBoard);
  boardReplayBtn?.addEventListener('click', () => {
    closeBoard();
    onPlayAgain?.();
  });

  function getHighScore() {
    return scores.length > 0 ? scores[0].score : 0;
  }

  return {
    fetchScores,
    openEntryModal,
    openBoard,
    closeBoard,
    isAnyOpen,
    getHighScore,
    getSource: () => source,
  };
}
