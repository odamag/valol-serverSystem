import { useState, useEffect, useCallback, useRef } from 'react'

const STATUS_LABELS = {
  ready:   { label: '✨ オンライン',      cls: 'ready' },
  loading: { label: '⏳ 起動処理中...',   cls: 'loading' },
  pending: { label: '🚀 サーバー準備中...', cls: 'pending' },
  closing: { label: '🔴 終了処理中...',   cls: 'closing' },
  stopped: { label: '停止中',             cls: 'stopped' },
}

// 接続先の表示。名前（host）があれば名前だけ（25565 は既定のポートなので省く）、無ければ ip:port
function connectTarget(server) {
  const addr = server.host || server.ip
  return server.host && server.port === 25565 ? addr : `${addr}:${server.port}`
}

const DIFFICULTY_LABELS = { peaceful: 'ピースフル', easy: 'イージー', normal: 'ノーマル', hard: 'ハード' }
const GAMEMODE_LABELS = { survival: 'サバイバル', creative: 'クリエイティブ' }
const WORLD_NAME_RE = /^[a-z0-9_-]{1,32}$/
const SEED_RE = /^[-0-9A-Za-z_]{0,32}$/

// ワールドの設定を「難易度・ハードコア・モード」の短い文字列にする（分からない項目は出さない）
function worldSummary(w) {
  const parts = []
  if (w.difficulty) parts.push(DIFFICULTY_LABELS[w.difficulty] ?? w.difficulty)
  if (w.hardcore) parts.push('ハードコア')
  if (w.gamemode) parts.push(GAMEMODE_LABELS[w.gamemode] ?? w.gamemode)
  return parts.join('・')
}

// 停止中のカードに出す、ワールド切り替え（誰でも）
function WorldSwitcher({ serverKey, server, onAction, actionLoading }) {
  const worlds = server.worlds ?? []
  const [selected, setSelected] = useState(server.world || worlds[0]?.name || '')
  if (worlds.length < 2) return null
  const info = worlds.find((w) => w.name === selected)
  return (
    <div className="server-section">
      <label className="server-field-label">ワールド</label>
      <select
        className="server-input"
        value={selected}
        disabled={actionLoading}
        onChange={(e) => setSelected(e.target.value)}
      >
        {worlds.map((w) => (
          <option key={w.name} value={w.name}>
            {w.name}{worldSummary(w) ? `（${worldSummary(w)}）` : ''}
          </option>
        ))}
      </select>
      {info && worldSummary(info) && <p className="server-info-text">{worldSummary(info)}</p>}
      <button
        className="btn btn-primary"
        disabled={actionLoading || !selected}
        onClick={() => onAction('world', serverKey, { world: selected })}
      >
        このワールドで起動
      </button>
    </div>
  )
}

// 管理者メニュー（更新・ワールドの作成と削除）。パスワードは送ったあと消す
function AdminMenu({ serverKey, server, onAction, actionLoading }) {
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [seed, setSeed] = useState('')
  const [difficulty, setDifficulty] = useState('normal')
  const [hardcore, setHardcore] = useState(false)
  const [gamemode, setGamemode] = useState('survival')
  const [deleteTarget, setDeleteTarget] = useState('')

  if (!server.adminEnabled) {
    return <p className="server-info-text">管理者パスワードが未設定です</p>
  }

  const stopped = server.displayState === 'stopped'
  const nameOk = WORLD_NAME_RE.test(name)
  const seedOk = SEED_RE.test(seed)
  const deletable = (server.worlds ?? []).filter((w) => w.name !== server.world)

  async function send(path, body) {
    const ok = await onAction(path, serverKey, { ...body, adminPassword: password })
    setPassword('')
    return ok
  }

  return (
    <details className="admin-menu">
      <summary>管理者メニュー</summary>
      <div className="server-section">
        <label className="server-field-label">管理者パスワード</label>
        <input
          className="server-input"
          type="password"
          autoComplete="off"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>

      {stopped && server.updateAvailable && (
        <div className="server-section">
          <button
            className="btn btn-primary"
            disabled={actionLoading || !password}
            onClick={() => {
              if (confirm(`元のバージョンには戻せません。遊ぶ人全員のクライアントも ${server.latestVersion} にしてください。`)) {
                send('update', {})
              }
            }}
          >
            最新版（{server.latestVersion}）に更新して起動
          </button>
        </div>
      )}

      {stopped && (
        <div className="server-section">
          <label className="server-field-label">新しいワールド</label>
          <input
            className="server-input"
            placeholder="名前（a-z 0-9 _ - 、1〜32文字）"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          {name && !nameOk && (
            <p className="server-warn">名前は半角英小文字・数字・_ - の 1〜32 文字にしてください</p>
          )}
          <input
            className="server-input"
            placeholder="シード（任意）"
            value={seed}
            onChange={(e) => setSeed(e.target.value)}
          />
          {!seedOk && <p className="server-warn">シードは英数字・_ - の 32 文字までです</p>}
          <select
            className="server-input"
            value={hardcore ? 'hard' : difficulty}
            disabled={hardcore}
            onChange={(e) => setDifficulty(e.target.value)}
          >
            {Object.entries(DIFFICULTY_LABELS).map(([v, l]) => (
              <option key={v} value={v}>{l}</option>
            ))}
          </select>
          <select
            className="server-input"
            value={hardcore ? 'survival' : gamemode}
            disabled={hardcore}
            onChange={(e) => setGamemode(e.target.value)}
          >
            {Object.entries(GAMEMODE_LABELS).map(([v, l]) => (
              <option key={v} value={v}>{l}</option>
            ))}
          </select>
          <label className="server-check">
            <input type="checkbox" checked={hardcore} onChange={(e) => setHardcore(e.target.checked)} />
            ハードコア（ハード・サバイバル固定）
          </label>
          <button
            className="btn btn-primary"
            disabled={actionLoading || !password || !nameOk || !seedOk}
            onClick={() =>
              send('world/create', {
                world: name,
                seed,
                difficulty: hardcore ? 'hard' : difficulty,
                hardcore,
                gamemode: hardcore ? 'survival' : gamemode,
              })
            }
          >
            作成して起動
          </button>
        </div>
      )}

      <div className="server-section">
        <label className="server-field-label">ワールドの削除</label>
        <select
          className="server-input"
          value={deleteTarget}
          onChange={(e) => setDeleteTarget(e.target.value)}
        >
          <option value="">選んでください</option>
          {deletable.map((w) => (
            <option key={w.name} value={w.name}>{w.name}</option>
          ))}
        </select>
        <button
          className="btn btn-danger"
          disabled={actionLoading || !password || !deleteTarget}
          onClick={async () => {
            if (confirm(`ワールド「${deleteTarget}」を削除します。元に戻せません（戻せるのは週 1 回のスナップショットからだけ）。`)) {
              await send('world/delete', { world: deleteTarget })
              setDeleteTarget('')
            }
          }}
        >
          削除
        </button>
      </div>
    </details>
  )
}

function ServerCard({ serverKey, server, onAction, actionLoading }) {
  const { label, cls } = STATUS_LABELS[server.displayState] ?? STATUS_LABELS.stopped
  const currentWorld = (server.worlds ?? []).find((w) => w.name === server.world)

  async function copyIp() {
    const text = connectTarget(server)
    await navigator.clipboard.writeText(text)
    alert(`コピーしました: ${text}`)
  }

  return (
    <div className="server-card">
      <div className={`server-card-header ${serverKey}`}>
        <span>{server.name}</span>
      </div>
      <div className="server-card-body">
        <div className={`status-badge ${cls}`}>{label}</div>

        {server.version && (
          <p className="server-info-text">
            バージョン: {server.version}
            {server.updateAvailable && server.latestVersion ? `（最新 ${server.latestVersion}）` : ''}
          </p>
        )}
        {server.updateError && (
          <p className="server-warn">前回の更新に失敗しました: {server.updateError}</p>
        )}
        {server.world && (
          <p className="server-info-text">
            ワールド: {server.world}
            {currentWorld && worldSummary(currentWorld) ? `（${worldSummary(currentWorld)}）` : ''}
          </p>
        )}
        {typeof server.diskFreeGb === 'number' && server.diskFreeGb < 2 && (
          <p className="server-warn">データ領域の空きが少なくなっています（残り {server.diskFreeGb} GB）</p>
        )}

        {server.displayState === 'ready' && (
          <>
            <p className="server-info-text">接続先をタップしてコピー</p>
            <div className="ip-box" onClick={copyIp} role="button" tabIndex={0}>
              <span>{connectTarget(server)}</span>
              <span className="ip-copy-hint">📋 コピー</span>
            </div>
            <button
              className="btn btn-danger"
              disabled={actionLoading}
              onClick={() => {
                if (confirm('本当に停止しますか？')) {
                  onAction('stop', serverKey, server.instanceId)
                }
              }}
            >
              停止
            </button>
          </>
        )}

        {server.displayState === 'loading' && (
          <p className="server-info-text">起動完了まで数分かかります。自動更新中...</p>
        )}

        {server.displayState === 'pending' && (
          <p className="server-info-text">サーバーを起動しています...</p>
        )}

        {server.displayState === 'closing' && (
          <>
            <p className="server-info-text">データを保存して電源を切っています。停止するまで数分お待ちください。</p>
            <button className="btn btn-secondary" disabled>起動できません</button>
          </>
        )}

        {server.displayState === 'stopped' && (
          <>
            <button
              className="btn btn-primary"
              disabled={actionLoading}
              onClick={() => onAction('start', serverKey, null)}
            >
              {actionLoading ? '🚀 起動リクエスト中...' : '起動する'}
            </button>
            <WorldSwitcher
              serverKey={serverKey}
              server={server}
              onAction={onAction}
              actionLoading={actionLoading}
            />
          </>
        )}

        {(server.displayState === 'stopped' || server.displayState === 'ready') && (
          <AdminMenu
            serverKey={serverKey}
            server={server}
            onAction={onAction}
            actionLoading={actionLoading}
          />
        )}
      </div>
    </div>
  )
}

export default function ServerControl() {
  const [servers, setServers] = useState(null)
  const [message, setMessage] = useState('')
  const [actionLoading, setActionLoading] = useState(false)
  const [unauthorized, setUnauthorized] = useState(false)
  const prevServersRef = useRef({})

  function fireNotification(server) {
    if (Notification.permission !== 'granted') return
    new Notification(`${server.name} が起動しました！`, {
      body: `接続先: ${connectTarget(server)}`,
      icon: '/favicon.ico',
    })
  }

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/servers', { credentials: 'include' })
      if (res.status === 401) {
        setUnauthorized(true)
        return
      }
      const data = await res.json()
      if (data.servers) {
        const prev = prevServersRef.current
        for (const [key, server] of Object.entries(data.servers)) {
          if (server.displayState === 'ready' && prev[key]?.displayState !== 'ready') {
            fireNotification(server)
          }
        }
        prevServersRef.current = data.servers
        setServers(data.servers)
      }
      if (data.message) setMessage(data.message)
    } catch {
      /* silent */
    }
  }, [])

  useEffect(() => {
    // 合言葉の確認が切れている（401）あいだは、無駄な問い合わせをしないよう止める
    if (unauthorized) return undefined
    fetchStatus()
    const interval = setInterval(fetchStatus, 5000)
    return () => clearInterval(interval)
  }, [fetchStatus, unauthorized])

  // action は 'start' / 'stop' / 'world' / 'update' / 'world/create' / 'world/delete'。body があれば JSON で送る
  async function handleAction(action, target, body) {
    if (action === 'start' && Notification.permission === 'default') {
      await Notification.requestPermission()
    }
    setActionLoading(true)
    setMessage('')
    try {
      // 停止対象はサーバー側が決める（instanceId は送らない）。start/stop はボディなし。
      const hasBody = body && typeof body === 'object'
      const res = await fetch(`/api/v1/servers/${encodeURIComponent(target)}/${action}`, {
        method: 'POST',
        credentials: 'include',
        ...(hasBody
          ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
          : {}),
      })
      if (res.status === 401) {
        setUnauthorized(true)
        return
      }
      const data = await res.json()
      if (data.message) setMessage(data.message)
      await fetchStatus()
    } catch {
      setMessage('通信エラーが発生しました')
    } finally {
      setActionLoading(false)
    }
  }

  return (
    <>
      <div className="page-header">
        <h1 className="page-title">⚡ サーバー起動</h1>
        <p className="page-subtitle">Minecraft の AWS サーバーを管理します</p>
      </div>

      {unauthorized ? (
        <div className="message-banner">
          合言葉の確認が切れました。{' '}
          {/* 読み直すと SiteGate が合言葉の入力欄を出す */}
          <a href="/server" onClick={(e) => { e.preventDefault(); window.location.reload() }}>
            ページを読み直す
          </a>
        </div>
      ) : null}

      {message && <div className="message-banner">{message}</div>}

      {unauthorized ? null : servers === null ? (
        <div className="loading-screen" style={{ minHeight: 'unset', padding: '60px 0' }}>
          <div className="loading-spinner" />
          <p>サーバー情報を取得中...</p>
        </div>
      ) : (
        <div className="server-grid">
          {Object.entries(servers).map(([key, server]) => (
            <ServerCard
              key={key}
              serverKey={key}
              server={server}
              onAction={handleAction}
              actionLoading={actionLoading}
            />
          ))}
        </div>
      )}

      <p className="refresh-note">5秒ごとに自動更新</p>
    </>
  )
}
