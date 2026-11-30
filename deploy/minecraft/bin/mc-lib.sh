# shellcheck shell=bash
# Minecraft のサーバー側スクリプトで共通に使うもの（source して使う）。

set -euo pipefail

# 設定（無ければ既定値）。書き方は deploy/minecraft/minecraft.env.example
if [ -f /etc/minecraft/env ]; then
  set -a
  # shellcheck disable=SC1091
  . /etc/minecraft/env
  set +a
fi
MC_DIR="${MC_DIR:-/srv/minecraft/server}"
IDLE_MINUTES="${IDLE_MINUTES:-15}"
BACKUP_EVERY_DAYS="${BACKUP_EVERY_DAYS:-7}"

log() { echo "[$(basename "$0")] $*"; }

# インスタンスメタデータ（IMDSv2）
imds() {
  local token
  token=$(curl -fsS -m 3 -X PUT http://169.254.169.254/latest/api/token \
    -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')
  curl -fsS -m 3 -H "X-aws-ec2-metadata-token: $token" "http://169.254.169.254/latest/meta-data/$1"
}

# 自分のインスタンスの GameStatus タグを書く（サイトの「準備完了」の表示に使う）
set_game_status() {
  local id region
  id=$(imds instance-id)
  region=$(imds placement/region)
  aws ec2 create-tags --region "$region" --resources "$id" --tags "Key=GameStatus,Value=$1"
}
