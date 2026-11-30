#!/bin/bash
# 新しい arm64 のインスタンス（Amazon Linux 2023）に 1 回だけ流すセットアップ。
# スポットのインスタンスと、待機用のオンデマンドのインスタンスの両方で流す。
#
# 使い方（インスタンスの中で。リポジトリの deploy/minecraft を /tmp/minecraft に置いてから）:
#   sudo bash /tmp/minecraft/setup.sh            # OS 側だけ（Java・ユーザー・スクリプト・systemd）
#   sudo bash /tmp/minecraft/setup.sh --format   # さらにデータの EBS を初めてフォーマットする（1 回目だけ）
#
# --format は空の EBS にだけ使う。中身のある EBS に流すと消える（ラベル mcdata が付いていれば止まる）。
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)

[ "$(uname -m)" = aarch64 ] || { echo "arm64（aarch64）のインスタンスで流してください" >&2; exit 1; }

# Java（Amazon Corretto 21 の arm64 版。ヘッドレス）と、バックアップに使う zstd
dnf install -y java-21-amazon-corretto-headless zstd
java -version

# 実行ユーザー。オンデマンドへ EBS を付け替えてもファイルの持ち主が変わらないよう、UID を固定する
getent group minecraft >/dev/null || groupadd --gid 25565 minecraft
id minecraft >/dev/null 2>&1 || useradd --uid 25565 --gid minecraft --home-dir /srv/minecraft \
  --no-create-home --shell /sbin/nologin minecraft

# データの EBS（ルートではない、2 本目のディスク）をラベル mcdata で /srv/minecraft にマウントする
mkdir -p /srv/minecraft
if [ "${1:-}" = "--format" ]; then
  if blkid -L mcdata >/dev/null 2>&1; then
    echo "ラベル mcdata のファイルシステムがもうあります。フォーマットしません" >&2
    exit 1
  fi
  root_disk=$(lsblk -no PKNAME "$(findmnt -no SOURCE /)")
  mapfile -t disks < <(lsblk -dno NAME,TYPE | awk '$2=="disk"{print $1}' | grep -vx "$root_disk")
  [ "${#disks[@]}" -eq 1 ] || { echo "2 本目のディスクが 1 つに決まりません: ${disks[*]}" >&2; exit 1; }
  dev="/dev/${disks[0]}"
  if [ -n "$(blkid -o value -s TYPE "$dev" || true)" ]; then
    echo "$dev にはもうファイルシステムがあります。フォーマットしません" >&2
    exit 1
  fi
  lsblk "$dev"
  read -r -p "$dev を xfs でフォーマットします（中身は消えます）。よければ yes: " ans
  [ "$ans" = yes ] || exit 1
  mkfs.xfs -L mcdata "$dev"
fi
grep -q 'LABEL=mcdata' /etc/fstab || \
  echo 'LABEL=mcdata /srv/minecraft xfs defaults,nofail,x-systemd.device-timeout=10s 0 2' >> /etc/fstab
systemctl daemon-reload
mount -a || true
if mountpoint -q /srv/minecraft; then
  mkdir -p /srv/minecraft/server
  chown minecraft:minecraft /srv/minecraft /srv/minecraft/server
else
  echo "（データの EBS が付いていないので、マウントは飛ばしました。付けたら自動でマウントされます）"
fi

# スクリプト
install -d /usr/local/lib/minecraft /etc/minecraft
install -m 0644 "$here/bin/mc-lib.sh" /usr/local/lib/minecraft/mc-lib.sh
for f in mc-rcon mc-stop mc-mark-online mc-update-dns mc-backup mc-idle-check; do
  install -m 0755 "$here/bin/$f" "/usr/local/bin/$f"
done
[ -f /etc/minecraft/env ] || install -m 0644 "$here/minecraft.env.example" /etc/minecraft/env

# systemd
for f in minecraft.service minecraft-idle.service minecraft-idle.timer minecraft-dns.service; do
  install -m 0644 "$here/systemd/$f" "/etc/systemd/system/$f"
done
systemctl daemon-reload
systemctl enable minecraft.service minecraft-idle.timer minecraft-dns.service

# セットアップの間は自動で止まらないようにしておく（終わったら消す）
touch /etc/minecraft/no-autostop

echo
echo "できました。次: /etc/minecraft/env を書く → /srv/minecraft/server にサーバーを置く → server.properties で RCON を有効にする"
echo "作業が終わったら sudo rm /etc/minecraft/no-autostop（自動停止を有効にする）"
