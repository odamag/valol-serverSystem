# Minecraft サーバー（EC2・永続スポットの停止/起動）

Minecraft のサーバーは「1 台のインスタンスを止めたり起動したりして使い続ける」方式で動かす。
以前の「ボタンのたびに one-time スポットを新しく作り、インストールして S3 からワールドを戻し、無人で終了する」方式からの移行手順もここに書く。

- サイト（VPS の Rust）は `StartInstances` / `StopInstances` をするだけ（`server/src/services/game_servers.rs`）。新しく作ったり、終了したりはしない。
- サーバー本体・Java・設定・ワールドは EBS（gp3）に置いたまま。停止中も残る。毎回のインストールと S3 からの復元はしない。
- 無人が 15 分続いたら、サーバー自身が `save-all` → Minecraft を止める →（週 1 回）S3 にバックアップ → OS を止める。インスタンスは**停止**になる。
- スポットに空きが無くて起動できないときは、データの EBS を待機用のオンデマンドへ付け替えて起動する（任意）。
- 停止すると公開 IP が変わるので、起動のたびに Route 53 の A レコードを書き換える（Elastic IP は停止中も課金されるので使わない）。

## 構成

| もの | 中身 | タグ |
|---|---|---|
| スポットのインスタンス | m7g.large（arm64）、Amazon Linux 2023、永続（persistent）スポット、中断時 **stop**、OS からの shutdown も **stop** | `Name=minecraft-arm`、`ServerSystem=minecraft` |
| ルートの EBS（スポット） | gp3 8 GiB。OS・Java（Corretto 21 arm64）・スクリプト・systemd | `Name=minecraft-arm` |
| データの EBS | gp3 12 GiB、xfs、ラベル `mcdata`、`/srv/minecraft` にマウント。サーバー本体・設定・ワールド。**DeleteOnTermination=false** | `Name=minecraft-arm-data`、`ServerSystem=minecraft` |
| 待機用のオンデマンド（任意） | m7g.large、同じサブネット（EBS は AZ をまたげない）、ルートの EBS gp3 8 GiB だけ。ふだんは停止 | `Name=minecraft-arm-ondemand`、`ServerSystem=minecraft` |

ルートとデータを分けているのは、スポットに空きが無いときにデータの EBS だけを付け替えられるようにするため。待機用のオンデマンドを作らなくても、この分け方のままでよい（あとから足せる）。

**止めている間にかかるお金**（東京の gp3 はおよそ $0.096/GiB・月）:

| 構成 | EBS | 月額のめやす |
|---|---|---|
| スポットだけ | 8 + 12 = 20 GiB | 約 $1.9 |
| 待機用のオンデマンドも置く | 20 + 8 = 28 GiB | 約 $2.7 |

ほかに、動かしている間のインスタンス代と、公開 IPv4 の料金（動いている間だけ）、S3 のバックアップ数世代分。

### ファイル

| ファイル | 置き場所（インスタンスの中） | 役割 |
|---|---|---|
| `setup.sh` | — | 1 回だけ流すセットアップ（Java・ユーザー・マウント・スクリプト・systemd） |
| `minecraft.env.example` | `/etc/minecraft/env` | 設定（JVM のオプション・自動停止の分・S3・DNS） |
| `systemd/minecraft.service` | `/etc/systemd/system/` | サーバー本体。起動時に自動で立ち上がる。止めるときは RCON の `stop` で保存してから終わる |
| `systemd/minecraft-idle.{service,timer}` | 〃 | 1 分ごとに人数を見て、無人 15 分で止める |
| `systemd/minecraft-dns.service` | 〃 | 起動のたびに DNS を今の公開 IP に向ける |
| `bin/mc-rcon` | `/usr/local/bin/` | RCON のクライアント（Python。ほかに何も入れなくてよい） |
| `bin/mc-stop` | 〃 | `ExecStop`。`stop` を送ってプロセスが終わるまで待つ |
| `bin/mc-mark-online` | 〃 | `ExecStartPost`。RCON が応答したら `GameStatus=Online` |
| `bin/mc-idle-check` | 〃 | 自動停止と、スポットの中断の予告での `save-all` |
| `bin/mc-backup` | 〃 | `.tar.zst` にまとめて S3 へ（`--if-due` で週 1 回） |
| `bin/mc-update-dns` | 〃 | Route 53 の A レコードの UPSERT |
| `bin/mc-lib.sh` | `/usr/local/lib/minecraft/` | 共通の関数 |
| `iam/instance-role-policy.json` | — | インスタンスのロールの権限 |
| `iam/s3-lifecycle-rule.json` | — | バックアップを直近の数世代だけ残すルール |

VPS（サイト）側の権限は [`deploy/iam/`](../iam/README.md)。

### 自動停止と `save-all` の流れ

```
minecraft-idle.timer（1 分ごと）→ mc-idle-check
  ├ スポットの中断の予告（IMDS の spot/instance-action）が来ている → say で知らせて save-all flush（このあと EC2 が止める）
  ├ mc-rcon list で人数を見る（RCON が応答しない＝読み込み中も 0 人と数える）
  ├ 1 人以上 → カウンタを 0 に
  └ 0 人が IDLE_MINUTES 分続いた（/etc/minecraft/no-autostop があれば止めない）
      → say で知らせる → save-all flush
      → systemctl stop minecraft（mc-stop が RCON の stop を送り、終わるまで待つ）
      → mc-backup --if-due（前回から 7 日たっていれば S3 へ）
      → systemctl poweroff（＝インスタンスの停止）
```

サイトの「停止」ボタンや、スポットの中断で止まるときも、OS のシャットダウンで systemd が `minecraft.service` を止めるので、`mc-stop`（RCON の `stop`。ワールドを保存して終わる）が流れる。

---

## 移行手順

旧サーバー（起動テンプレートからの one-time スポット）は、最後の「切り替え」まで今のまま使える。
新しいインスタンスには `Name=minecraft` を付けないので、旧方式のサイトからは見えず、終了もされない（旧ポリシーの終了は `Name=minecraft` に限っている）。

コマンドは AWS CloudShell（東京リージョン）で流す。`<...>` は自分の値に置き換える。
**削除・終了・上書きをする手順には「⚠️」を付けた。流す前に、対象を確かめてから進める。**

### 0. 今の構成を調べる（読むだけ）

```bash
LT=<旧サーバーの起動テンプレート ID（VPS の EC2_LT_MINECRAFT）>
aws ec2 describe-launch-template-versions --launch-template-id "$LT" --versions '$Latest' \
  --query 'LaunchTemplateVersions[0].LaunchTemplateData.{Image:ImageId,Type:InstanceType,Subnet:NetworkInterfaces[0].SubnetId,SG:[SecurityGroupIds,NetworkInterfaces[0].Groups],Key:KeyName,Profile:IamInstanceProfile,Disk:BlockDeviceMappings}'
# 起動スクリプト（ユーザーデータ）を読む。サーバーの種類・バージョン・jar の取り方・S3 のバックアップの場所と形式を控える
aws ec2 describe-launch-template-versions --launch-template-id "$LT" --versions '$Latest' \
  --query 'LaunchTemplateVersions[0].LaunchTemplateData.UserData' --output text | base64 -d > olduserdata.sh
less olduserdata.sh
```

控えるもの: サブネット（とその AZ）、セキュリティグループ（25565 が開いているもの。**25575＝RCON は開けない**）、
キーペアを使っているか、S3 のバケットとバックアップのキー、Minecraft の種類（Vanilla / Paper / Fabric / Forge など）とバージョン、MOD・プラグインの有無。

### 1. インスタンスのロールを作る

```bash
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
ZONE=<Route 53 のホストゾーン ID>
DNS_NAME=<mc.valolbeta.com など>
BUCKET=<バックアップの S3 バケット>
OLD_PREFIX=<旧バックアップのキーの先頭（例 minecraft/）>
curl -fsSL https://raw.githubusercontent.com/odamag/valol-serverSystem/main/deploy/minecraft/iam/instance-role-policy.json \
  | sed -e "s/ACCOUNT_ID/$ACCOUNT/g" -e "s/HOSTED_ZONE_ID/$ZONE/g" -e "s/MINECRAFT_DNS_NAME/$DNS_NAME/g" \
        -e "s/BUCKET_NAME/$BUCKET/g" -e "s#OLD_BACKUP_PREFIX#$OLD_PREFIX#g" > role-policy.json
grep -E 'ACCOUNT_ID|HOSTED_ZONE_ID|MINECRAFT_DNS_NAME|BUCKET_NAME|OLD_BACKUP_PREFIX' role-policy.json || echo 置き換え済み

cat > trust.json <<'EOF'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}
EOF
aws iam create-role --role-name minecraft-arm-instance --assume-role-policy-document file://trust.json
aws iam put-role-policy --role-name minecraft-arm-instance --policy-name minecraft-arm --policy-document file://role-policy.json
# SSH を開けずに Session Manager で入るため
aws iam attach-role-policy --role-name minecraft-arm-instance --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
aws iam create-instance-profile --instance-profile-name minecraft-arm-instance
aws iam add-role-to-instance-profile --instance-profile-name minecraft-arm-instance --role-name minecraft-arm-instance
```

（main にマージする前に流すときは、curl の URL の `main` をこのブランチ名にする。以下も同じ。）

### 2. 新しい arm64 のインスタンスを作る（永続スポット・中断時 stop）

旧サーバーの起動テンプレートは**変えない**（旧サーバーは `$Latest` で起動しているため）。テンプレートを使わずに作る。

```bash
SUBNET=<手順 0 のサブネット>
SG=<手順 0 のセキュリティグループ>
AMI=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 \
  --query Parameter.Value --output text)
aws ec2 run-instances \
  --image-id "$AMI" --instance-type m7g.large \
  --subnet-id "$SUBNET" --security-group-ids "$SG" \
  --iam-instance-profile Name=minecraft-arm-instance \
  --metadata-options HttpTokens=required,HttpEndpoint=enabled \
  --instance-initiated-shutdown-behavior stop \
  --instance-market-options '{"MarketType":"spot","SpotOptions":{"SpotInstanceType":"persistent","InstanceInterruptionBehavior":"stop"}}' \
  --block-device-mappings '[
    {"DeviceName":"/dev/xvda","Ebs":{"VolumeSize":8,"VolumeType":"gp3","DeleteOnTermination":true}},
    {"DeviceName":"/dev/sdf","Ebs":{"VolumeSize":12,"VolumeType":"gp3","DeleteOnTermination":false}}]' \
  --tag-specifications \
    'ResourceType=instance,Tags=[{Key=Name,Value=minecraft-arm},{Key=ServerSystem,Value=minecraft},{Key=GameStatus,Value=Booting}]' \
    'ResourceType=volume,Tags=[{Key=Name,Value=minecraft-arm}]' \
    'ResourceType=spot-instances-request,Tags=[{Key=Name,Value=minecraft-arm}]' \
  --query 'Instances[0].InstanceId' --output text
```

出てきた ID を `SPOT` に入れ、データの EBS にだけ `ServerSystem=minecraft` を付ける（ルートの EBS には付けない。サイトが付け外しできるのはこのタグのものだけ）:

```bash
SPOT=i-...
VOL=$(aws ec2 describe-instances --instance-ids "$SPOT" \
  --query "Reservations[0].Instances[0].BlockDeviceMappings[?DeviceName=='/dev/sdf'].Ebs.VolumeId" --output text)
echo "$VOL"
aws ec2 create-tags --resources "$VOL" --tags Key=Name,Value=minecraft-arm-data Key=ServerSystem,Value=minecraft
```

ワールドが大きいとき（S3 のバックアップを展開して 8 GiB を超えそうなとき）は、`/dev/sdf` の `VolumeSize` を増やす（あとからでも `modify-volume` と `xfs_growfs` で増やせる。減らせない）。

### 3. セットアップ（インスタンスの中）

Session Manager で入る（EC2 → インスタンス → 接続 → セッションマネージャー）。

```bash
sudo dnf install -y git
git clone --depth 1 https://github.com/odamag/valol-serverSystem.git /tmp/repo   # マージ前は -b <ブランチ名>
sudo bash /tmp/repo/deploy/minecraft/setup.sh --format   # データの EBS を初めて使うときだけ --format
```

`--format` は、空の 2 本目のディスクにだけ効く（ファイルシステムがあれば止まる）。フォーマットの前に `yes` の入力を求める。
セットアップは `/etc/minecraft/no-autostop` を作るので、作業の途中で自動停止はしない。

`/etc/minecraft/env` を書く（見本は `minecraft.env.example`。**移行中は `DNS_NAME` と `HOSTED_ZONE_ID` を空のまま**にする。入れると、旧サーバーが使っている名前を新しいほうへ向けてしまう）:

```bash
sudo vi /etc/minecraft/env
```

### 4. サーバーを置いて、ワールドを戻す

旧サーバーの起動スクリプト（手順 0 の `olduserdata.sh`）と同じサーバー・同じバージョンを `/srv/minecraft/server` に置き、S3 の最新のバックアップを展開する。
旧サーバーで最後に遊んだあと（バックアップが上がったあと）のものを使う。

```bash
cd /srv/minecraft/server
# 例: Vanilla。URL とバージョンは olduserdata.sh と同じものにする
sudo -u minecraft curl -fL -o server.jar '<サーバーの jar の URL>'
# 旧バックアップを展開する（形式は olduserdata.sh の復元のところに合わせる。例は tar.gz）
aws s3 cp "s3://<バケット>/<旧バックアップのキー>" /tmp/old-world.tar.gz
sudo -u minecraft tar -xzf /tmp/old-world.tar.gz -C /srv/minecraft/server
echo 'eula=true' | sudo -u minecraft tee eula.txt
```

`server.properties` で RCON を有効にする（パスワードは長いランダムな文字列。外には出さない。25575 はセキュリティグループで開けない）:

```bash
pw=$(openssl rand -hex 24)
sudo -u minecraft sed -i \
  -e 's/^enable-rcon=.*/enable-rcon=true/' \
  -e "s/^rcon.password=.*/rcon.password=$pw/" \
  -e 's/^rcon.port=.*/rcon.port=25575/' server.properties
grep -E '^(enable-rcon|rcon\.port)=' server.properties
sudo chown -R minecraft:minecraft /srv/minecraft
sudo chmod 640 server.properties   # RCON のパスワードが入るので、minecraft と root だけが読めるように
```

（`server.properties` がまだ無ければ、1 回 `sudo systemctl start minecraft` して作らせ、止めてから書き換える。）

### 5. 動作確認（旧サーバーは触らない）

```bash
sudo systemctl start minecraft
journalctl -u minecraft -f            # "Done (...)!" が出るまで
sudo mc-rcon list                     # RCON がつながる
aws ec2 describe-tags --filters "Name=resource-id,Values=$(curl -s -H "X-aws-ec2-metadata-token: $(curl -s -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')" http://169.254.169.254/latest/meta-data/instance-id)" "Name=key,Values=GameStatus"   # Online
```

確かめること:

| # | 確かめること | やり方 |
|---|---|---|
| 1 | マイクラから入れて、ワールドが旧サーバーと同じ | クライアントで `<公開 IP>:25565` に入る |
| 2 | OS を再起動しても Minecraft が自動で立ち上がる | `sudo reboot` → 入り直して `systemctl status minecraft` |
| 3 | 止めて起動し直しても、ワールドが残っている | CloudShell で `aws ec2 stop-instances --instance-ids $SPOT` → `stopped` になったら `start-instances` |
| 4 | 止めるときに保存される | 3 のとき、止める前に何か置いておき、起動後に残っているか見る。`journalctl -u minecraft -b -1` に `Saving worlds` がある |
| 5 | バックアップが S3 に上がる | `sudo mc-backup` → `aws s3api list-object-versions --bucket <バケット> --prefix minecraft/arm/` |
| 6 | 無人 15 分で止まる | `sudo rm /etc/minecraft/no-autostop` → だれも入らずに待つ → インスタンスが `stopped` になる。`journalctl -u minecraft-idle -b -1` |

6 まで終わったら、`no-autostop` は消したままにする。

### 6. （任意）待機用のオンデマンドを作る

スポットと**同じサブネット**に、ルートの EBS だけのオンデマンドを作る。

```bash
aws ec2 run-instances \
  --image-id "$AMI" --instance-type m7g.large \
  --subnet-id "$SUBNET" --security-group-ids "$SG" \
  --iam-instance-profile Name=minecraft-arm-instance \
  --metadata-options HttpTokens=required,HttpEndpoint=enabled \
  --instance-initiated-shutdown-behavior stop \
  --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"VolumeSize":8,"VolumeType":"gp3","DeleteOnTermination":true}}]' \
  --tag-specifications \
    'ResourceType=instance,Tags=[{Key=Name,Value=minecraft-arm-ondemand},{Key=ServerSystem,Value=minecraft},{Key=GameStatus,Value=Booting}]' \
    'ResourceType=volume,Tags=[{Key=Name,Value=minecraft-arm-ondemand}]' \
  --query 'Instances[0].InstanceId' --output text
```

中に入って `sudo bash /tmp/repo/deploy/minecraft/setup.sh`（`--format` は付けない）→ `/etc/minecraft/env` をスポットと同じに書く → `sudo rm /etc/minecraft/no-autostop` → `sudo poweroff`。
データの EBS が付いていない間は Minecraft は立ち上がらず、15 分で自分で止まる。

付け替えの確認（両方止まっているときに）:

```bash
OD=i-...
aws ec2 detach-volume --volume-id "$VOL" && aws ec2 wait volume-available --volume-ids "$VOL"
aws ec2 attach-volume --volume-id "$VOL" --instance-id "$OD" --device /dev/sdf && aws ec2 wait volume-in-use --volume-ids "$VOL"
aws ec2 start-instances --instance-ids "$OD"     # 入ってワールドが同じか見る → 止める
aws ec2 stop-instances --instance-ids "$OD" && aws ec2 wait instance-stopped --instance-ids "$OD"
aws ec2 detach-volume --volume-id "$VOL" && aws ec2 wait volume-available --volume-ids "$VOL"
aws ec2 attach-volume --volume-id "$VOL" --instance-id "$SPOT" --device /dev/sdf   # スポットに戻す
```

（戻し忘れても、サイトの起動ボタンが次にスポットへ戻す。）

### 7. 切り替え

だれも遊んでいないときにやる。

1. 旧サーバーが止まっている（終了している）ことと、旧方式の最後のバックアップが S3 に上がっていることを確かめる。
   手順 4 のあとに旧サーバーで遊んでいたら、新しいほうで手順 4 の展開をやり直す（⚠️ 新しいほうのワールドを上書きする。新しいほうで遊んでいないことを確かめてから）。
2. VPS の IAM ポリシーを新しい版にする（[deploy/iam/README.md](../iam/README.md) の「ポリシーを新しい版にする」と `--dry-run`）。
   ここから旧サーバーはサイトから操作できない。
3. VPS の `/etc/serversystem/env` に足す（`EC2_LT_MINECRAFT` の行は残しても読まれない）:
   ```
   EC2_INSTANCE_MINECRAFT=<SPOT>
   # 手順 6 をしたときだけ
   EC2_INSTANCE_MINECRAFT_ONDEMAND=<OD>
   EBS_VOLUME_MINECRAFT_DATA=<VOL>
   ```
4. この変更（PR）を main にマージする → GitHub Actions が VPS にデプロイし、サービスを再起動する。
   （env を先に足しておかないと、新しい版は起動時に `EC2_INSTANCE_MINECRAFT` が無いと言って止まる。）
5. サイトの「起動」を押す → `pending` → `loading` → `ready`。サイトに出る接続先（DNS 名）で入れる。
6. 新しいインスタンスの `/etc/minecraft/env` に `DNS_NAME` と `HOSTED_ZONE_ID` を入れる（次の起動から、サイトを開いていなくても名前が合う）。
7. サイトの「停止」を押す → `closing` → `stopped`。インスタンスが**停止**（終了ではない）になっている。

戻すとき: IAM ポリシーを控えた版に戻し、VPS を前のリリースに戻す（GitHub Actions の Deploy を手動で流し、`release` に前のリリースのディレクトリ名を入れる）。新しいインスタンスは止めておけばよい。

### 8. 後片付け（⚠️ すべて削除。新しいほうで数回遊んで問題がなかったあとに）

1 つずつ、対象を確かめてから消す。

- 旧サーバーの起動テンプレート（`aws ec2 describe-launch-templates --launch-template-ids $LT` で名前を確かめる）
- 旧サーバー専用の AMI とスナップショット（自分で作ったものがあれば）
- 旧サーバー用のインスタンスロール（新しいロールとは別のもの）
- 旧方式の S3 のバックアップ（新しいほうのバックアップが数世代たまってから。残しておいてもよい）
- VPS の `/etc/serversystem/env` の `EC2_LT_MINECRAFT` の行

---

## S3 のバックアップ（週 1 回・直近の数世代）

`mc-backup` は、毎回同じキー（`BACKUP_S3_URI`。例 `s3://<バケット>/minecraft/arm/world.tar.zst`）に上書きする。
世代はバケットのバージョニングで残し、ライフサイクルルールで「今の版 + 古い版 3 つ」だけ残す（それより古い版は 1 日後に消える）。
インスタンスのロールには `PutObject` しか渡していないので、インスタンスからバックアップを消すことはできない。

⚠️ 次の 2 つは、バケット全体に効く設定の変更。

- **バージョニング**は、一度有効にすると「無効」には戻せない（「停止」はできる）。ほかのプレフィックスの上書き・削除にも古い版が残るようになる（容量が増える）。
  同じバケットにほかのものを置いているなら、Minecraft 専用のバケットを作るほうが安全。
- `put-bucket-lifecycle-configuration` は、今あるルールを**すべて置き換える**。今のルールを取ってきて、足してから書く。

```bash
BUCKET=<バケット>
aws s3api get-bucket-versioning --bucket "$BUCKET"
aws s3api get-bucket-lifecycle-configuration --bucket "$BUCKET" > current.json || echo '{"Rules":[]}' > current.json
curl -fsSL https://raw.githubusercontent.com/odamag/valol-serverSystem/main/deploy/minecraft/iam/s3-lifecycle-rule.json > rule.json
jq --slurpfile r rule.json '{Rules: ((.Rules // []) | map(select(.ID != $r[0].ID))) + $r}' current.json > new.json
diff <(jq -S . current.json) <(jq -S . new.json)    # 足すのが 1 つだけか確かめる

aws s3api put-bucket-versioning --bucket "$BUCKET" --versioning-configuration Status=Enabled
aws s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" --lifecycle-configuration file://new.json
```

戻し方（新しいインスタンスや、作り直したインスタンスに）:

```bash
aws s3api list-object-versions --bucket "$BUCKET" --prefix minecraft/arm/ \
  --query 'Versions[].{Id:VersionId,Latest:IsLatest,Time:LastModified,Size:Size}' --output table
sudo systemctl stop minecraft
aws s3api get-object --bucket "$BUCKET" --key minecraft/arm/world.tar.zst [--version-id <版>] /tmp/world.tar.zst
# ⚠️ 今のワールドを上書きする。要るなら先に mv で別名にしておく
sudo -u minecraft tar --zstd -xf /tmp/world.tar.zst -C /srv/minecraft/server
sudo systemctl start minecraft
```

## 運用メモ

- **ログ**: `journalctl -u minecraft`、`journalctl -u minecraft-idle`、`journalctl -u minecraft-dns`。
- **作業中に止まらないようにする**: `sudo touch /etc/minecraft/no-autostop`（終わったら `sudo rm`）。
- **スポットの中断**: 2 分前の予告で `save-all flush` し、そのあと EC2 が止める（OS のシャットダウンで `stop` も流れる）。
  中断で止まったインスタンスは、空きが戻ると **EC2 が自動で起動し直す**ことがある。そのときも DNS は書き換わり、無人なら 15 分で止まる。
  中断で止まっている間は自分で起動できない（`IncorrectSpotRequestState`）ので、サイトはオンデマンドへ切り替える（手順 6 をしたとき）。
- **インスタンスタイプを変える**: 止めてから `aws ec2 modify-instance-attribute --instance-id $SPOT --instance-type '{"Value":"m7g.xlarge"}'`（arm64 のタイプだけ。x86 にはできない）。
- **⚠️ スポットのインスタンスを捨てるとき**: 先にスポットのリクエストをキャンセルする（`aws ec2 describe-instances --instance-ids $SPOT --query 'Reservations[0].Instances[0].SpotInstanceRequestId'` → `aws ec2 cancel-spot-instance-requests`）。
  キャンセルせずに終了すると、永続リクエストが新しいインスタンスを立ててしまう。データの EBS は `DeleteOnTermination=false` なので、終了しても残る（要らなければ別に消す）。
- **オンデマンドで動いたあと**: 次にサイトで起動するとき、データの EBS は自動でスポットへ戻る。
