# shellcheck shell=bash
# Minecraft のサーバー側スクリプトで共通に使うもの（source して使う）。
# 場所と URL は環境変数で差し替えられる（既定は本番の値。差し替えるのはテストのときだけ）。

set -euo pipefail

# 設定（無ければ既定値）。書き方は deploy/minecraft/minecraft.env.example
MC_ENV_FILE="${MC_ENV_FILE:-/etc/minecraft/env}"
if [ -f "$MC_ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$MC_ENV_FILE"
  set +a
fi
MC_ROOT="${MC_ROOT:-/srv/minecraft}"                 # データの EBS のマウント先
MC_DIR="${MC_DIR:-$MC_ROOT/server}"                  # サーバーとワールドを置くところ
MC_PRE_UPDATE="${MC_PRE_UPDATE:-$MC_ROOT/pre-update}" # 更新・ワールドを開く前のコピー
MC_JAR="${MC_JAR:-server.jar}"
IDLE_MINUTES="${IDLE_MINUTES:-15}"
IMDS_BASE="${IMDS_BASE:-http://169.254.169.254}"

log() { echo "[$(basename "$0")] $*"; }

# インスタンスメタデータ（IMDSv2）
imds_token() {
  curl -fsS -m 3 -X PUT "$IMDS_BASE/latest/api/token" -H 'X-aws-ec2-metadata-token-ttl-seconds: 60'
}
imds() {
  local token
  token=$(imds_token)
  curl -fsS -m 3 -H "X-aws-ec2-metadata-token: $token" "$IMDS_BASE/latest/meta-data/$1"
}

# インスタンスタグを読む（IMDS のインスタンスタグは InstanceMetadataTags=enabled が要る）。
# タグが無い（404）ときは何も出さずに成功。IMDS に届かないときは失敗（「タグが空」と取り違えないため）
imds_tag() {
  local token out code body
  token=$(imds_token) || return 1
  out=$(curl -sS -m 3 -w '\n%{http_code}' -H "X-aws-ec2-metadata-token: $token" \
    "$IMDS_BASE/latest/meta-data/tags/instance/$1") || return 1
  code=${out##*$'\n'}
  body=${out%$'\n'*}
  case "$code" in
    200) printf '%s' "$body" ;;
    404) ;;
    *) return 1 ;;
  esac
}

# 自分のインスタンスのタグを 1 つ書く。値は空文字でもよい（空＝「無い」と同じ）。
# 値には、タグに安全に書ける文字（英数字と空白と _ . : / = + @ -）だけを渡すこと
set_tag() {
  local id region
  id=$(imds instance-id) || return 1
  region=$(imds placement/region) || return 1
  aws ec2 create-tags --region "$region" --resources "$id" \
    --tags "[{\"Key\":\"$1\",\"Value\":\"$2\"}]"
}

# ---- ワールド ----------------------------------------------------------------

# ワールド名の決まり（サイトと共通）。パスの一部に使うので、この形だけを通す
valid_world_name() { [[ "$1" =~ ^[a-z0-9_-]{1,32}$ ]]; }

# server.properties の値を読む／書く（書くときは持ち主と権限を変えないよう、中身だけ置き換える）
get_prop() {
  [ -f "$MC_DIR/server.properties" ] || return 0
  sed -n "s/^$1=//p" "$MC_DIR/server.properties" | head -n 1
}
set_prop() {
  local f="$MC_DIR/server.properties" tmp
  tmp=$(mktemp) || return 1
  if grep -q "^$1=" "$f"; then
    awk -v k="$1" -v v="$2" 'index($0, k "=") == 1 { print k "=" v; next } { print }' "$f" >"$tmp"
  else
    cat "$f" >"$tmp"
    printf '%s=%s\n' "$1" "$2" >>"$tmp"
  fi
  cat "$tmp" >"$f"
  rm -f "$tmp"
}

# minecraft ユーザーがいれば、持ち主をそろえる（root で作ったファイルを Minecraft が読み書けるように）
own() { if id minecraft >/dev/null 2>&1; then chown -R minecraft:minecraft "$@"; fi; }

# ワールドのフォルダか（level.dat があるか、作る予定で .mc-settings だけあるもの。リンクは除く）
is_world_dir() {
  valid_world_name "$1" || return 1
  [ -d "$MC_DIR/$1" ] && [ ! -L "$MC_DIR/$1" ] || return 1
  [ -f "$MC_DIR/$1/level.dat" ] || [ -f "$MC_DIR/$1/.mc-settings" ]
}
has_level() { is_world_dir "$1" && [ -f "$MC_DIR/$1/level.dat" ]; }

list_worlds() {
  local d name
  for d in "$MC_DIR"/*/; do
    [ -d "$d" ] || continue
    name=${d%/}
    name=${name##*/}
    if is_world_dir "$name"; then echo "$name"; fi
  done
}

# .mc-settings（difficulty / hardcore / gamemode）の値を読む。決まった値以外は空にする
setting_get() {
  local v
  v=$(sed -n "s/^$2=//p" "$MC_DIR/$1/.mc-settings" 2>/dev/null | head -n 1)
  case "$2:$v" in
    difficulty:peaceful | difficulty:easy | difficulty:normal | difficulty:hard) printf '%s' "$v" ;;
    hardcore:0 | hardcore:1) printf '%s' "$v" ;;
    gamemode:survival | gamemode:creative | gamemode:adventure | gamemode:spectator) printf '%s' "$v" ;;
  esac
}

# 自分のタグ（McWorld・McWorlds・McWorldInfo・McDiskFree）を今の状態に合わせて書く
publish_world_tags() {
  local names info="" w names_joined="" free
  mapfile -t names < <(list_worlds)
  for w in "${names[@]}"; do
    names_joined="${names_joined:+$names_joined/}$w"
    info="${info:+$info/}$w:$(setting_get "$w" difficulty):$(setting_get "$w" hardcore):$(setting_get "$w" gamemode)"
  done
  # タグの値は 256 文字まで。入らなければ設定を省いて名前だけにし、それでも入らなければ後ろの名前を落とす
  [ "${#info}" -le 256 ] || info=$names_joined
  while [ "${#names_joined}" -gt 256 ]; do names_joined=${names_joined%/*}; done
  [ "${#info}" -le 256 ] || info=$names_joined
  free=$(df -Pk "$MC_ROOT" | awk 'NR==2 { print int($4 / 1048576) }')
  set_tag McWorld "$(get_prop level-name)" || true
  set_tag McWorlds "$names_joined" || true
  set_tag McWorldInfo "$info" || true
  set_tag McDiskFree "$free" || true
}

# McDeleteWorld があれば、そのワールドのフォルダを消してタグを空にする。
# 引数は「消してはいけないワールド」の名前（今使っているもの・これから使うもの）。
# 消した／もう無かったときは DELETED_WORLD に名前を入れる。断ったときは 1 を返す
DELETED_WORLD=""
apply_delete_request() {
  local del p real base
  DELETED_WORLD=""
  del=$(imds_tag McDeleteWorld) || { log "McDeleteWorld を読めませんでした"; return 1; }
  [ -n "$del" ] || return 0
  # 断るときもタグは空に戻す（残すと、あとでそのワールドが使われなくなった時に突然消えるため）
  if ! valid_world_name "$del"; then
    log "McDeleteWorld の名前が不正なので無視します"
    set_tag McDeleteWorld "" || true
    return 1
  fi
  for p in "$@"; do
    if [ "$del" = "$p" ]; then
      log "ワールド $del は使用中（または使う予定）なので消しません"
      set_tag McDeleteWorld "" || true
      return 1
    fi
  done
  if [ -e "$MC_DIR/$del" ]; then
    # 名前の正規表現に加え、リンクでないこと・MC_DIR の直下であること・ワールドであること（level.dat か .mc-settings）を確かめる
    base=$(cd "$MC_DIR" && pwd -P)
    real=$(cd "$MC_DIR/$del" 2>/dev/null && pwd -P) || real=""
    if [ -L "$MC_DIR/$del" ] || [ "$real" != "$base/$del" ] || ! is_world_dir "$del"; then
      log "$del はワールドのフォルダではないので消しません"
      set_tag McDeleteWorld "" || true
      return 1
    fi
    rm -rf -- "$real"
    log "ワールド $del を消しました"
  fi
  DELETED_WORLD=$del
  set_tag McDeleteWorld "" || true
}
