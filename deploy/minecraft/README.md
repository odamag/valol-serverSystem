# Minecraft サーバー（EC2・永続スポットの停止/起動）

Minecraft のサーバーは「1 台のインスタンスを止めたり起動したりして使い続ける」方式で動かす。
以前の「ボタンのたびに one-time スポットを新しく作り、インストールして S3 からワールドを戻し、無人で終了する」方式からの移行手順もここに書く。
サーバーへの接続（管理）は **SSH**（Session Manager は使わない）。

- サイト（VPS の Rust）は `StartInstances` / `StopInstances` をするだけ（`server/src/services/game_servers.rs`）。新しく作ったり、終了したりはしない。
- サーバー本体・Java・設定・ワールドは EBS（gp3）に置いたまま。停止中も残る。毎回のインストールと S3 からの復元はしない。
- 無人が 15 分続いたら、サーバー自身が `save-all` → Minecraft を止める → OS を止める。インスタンスは**停止**になる。
- バックアップは、データの EBS の**スナップショット**（DLM が週 1 回・4 世代。S3 へのバックアップはしない）。
- Minecraft のバージョンの更新と、ワールドの切り替え・作成・削除は、サイトがインスタンスの**タグ**で頼み、起動の直前に `mc-prepare` が実行する（[バージョンの更新とワールド](#バージョンの更新とワールド)）。
- スポットに空きが無くて起動できないときは、サイトに「しばらくしてからもう一度」と出す（旧方式と同じ）。オンデマンドには切り替えない（待機用のインスタンスの維持費をかけないため）。
- 停止すると公開 IP が変わるので、起動のたびに Route 53 の A レコードを書き換える（Elastic IP は停止中も課金されるので使わない）。

## 構成

| もの | 中身 | タグ |
|---|---|---|
| スポットのインスタンス | m7g.large（arm64）、Amazon Linux 2023、永続（persistent）スポット、中断時 **stop**、OS からの shutdown も **stop** | `Name=minecraft-arm`、`ServerSystem=minecraft` |
| ルートの EBS（スポット） | gp3 8 GiB。OS・Java（Corretto 21 arm64）・スクリプト・systemd | `Name=minecraft-arm` |
| データの EBS | gp3 12 GiB、xfs、ラベル `mcdata`、`/srv/minecraft` にマウント。サーバー本体・設定・ワールド・更新前のコピー（`pre-update/`）。**DeleteOnTermination=false** | `Name=minecraft-arm-data`、`Backup=minecraft-weekly` |
| EBS のスナップショット | DLM が週 1 回（日本時間の早朝）、4 世代 | （DLM のポリシーが付ける） |
| EC2 への接続 | **SSH**（22 番はセキュリティグループで自分の IP からだけ）。サイトは SSH も SSM も使わない | キーペア（`--key-name`） |

ルートとデータを分けても、合計 20 GiB で料金は 1 本のときと同じ。分けておくと、OS を作り直したりインスタンスを作り直したりするときに、ワールドの EBS を付け替えるだけで済む（スポットに空きが無いときにオンデマンドへ付け替える仕組みを、あとから足すこともできる）。

**止めている間にかかるお金**（東京の gp3 はおよそ $0.096/GiB・月）:

| EBS | 月額のめやす |
|---|---|
| 8 + 12 = 20 GiB | 約 $1.9 |

ほかに、動かしている間のインスタンス代と、公開 IPv4 の料金（動いている間だけ）、EBS スナップショット 4 世代分（変わったブロックだけなので、月に数十セントのめやす。下の「バックアップ」の節）。

### ファイル

| ファイル | 置き場所（インスタンスの中） | 役割 |
|---|---|---|
| `setup.sh` | — | 1 回だけ流すセットアップ（Java・rsync・ユーザー・マウント・スクリプト・systemd） |
| `minecraft.env.example` | `/etc/minecraft/env` | 設定（JVM のオプション・自動停止の分・DNS） |
| `systemd/minecraft.service` | `/etc/systemd/system/` | サーバー本体。起動時に自動で立ち上がる（直前に `mc-prepare`）。止めるときは RCON の `stop` で保存してから終わる |
| `systemd/minecraft-idle.{service,timer}` | 〃 | 1 分ごとに人数を見て、無人 15 分で止める |
| `systemd/minecraft-dns.service` | 〃 | 起動のたびに DNS を今の公開 IP に向ける |
| `bin/mc-rcon` | `/usr/local/bin/` | RCON のクライアント（Python。ほかに何も入れなくてよい） |
| `bin/mc-stop` | 〃 | `ExecStop`。`stop` を送ってプロセスが終わるまで待つ |
| `bin/mc-mark-online` | 〃 | `ExecStartPost`。RCON が応答したら `GameStatus=Online` |
| `bin/mc-prepare` | 〃 | `ExecStartPre=+`（root）。Web から頼まれた更新・ワールドの切り替え/作成/削除をして、タグに今の状態を書く。失敗しても起動は止めない |
| `bin/mc-idle-check` | 〃 | 自動停止、スポットの中断の予告での `save-all`、動いている間のワールド削除 |
| `bin/mc-update-dns` | 〃 | Route 53 の A レコードの UPSERT |
| `bin/mc-lib.sh` | `/usr/local/lib/minecraft/` | 共通の関数 |
| `iam/instance-role-policy.json` | — | インスタンスのロールの権限（自分のタグ書き込み・DNS・旧バックアップの読み出し） |

VPS（サイト）側の権限（インスタンスの起動/停止と、`McTargetVersion` などタグの書き込み）は [`deploy/iam/README.md`](../iam/README.md) を見る。

### 自動停止と `save-all` の流れ

```
minecraft-idle.timer（1 分ごと）→ mc-idle-check
  ├ スポットの中断の予告（IMDS の spot/instance-action）が来ている → say で知らせて save-all flush（このあと EC2 が止める）
  ├ mc-rcon list で人数を見る（RCON が応答しない＝読み込み中も 0 人と数える）
  ├ 1 人以上 → カウンタを 0 に
  └ 0 人が IDLE_MINUTES 分続いた（/etc/minecraft/no-autostop があれば止めない）
      → say で知らせる → save-all flush
      → systemctl stop minecraft（mc-stop が RCON の stop を送り、終わるまで待つ）
      → systemctl poweroff（＝インスタンスの停止）
（毎回、McDeleteWorld があれば、使っていないワールドを消す）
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

新しいインスタンス用のセキュリティグループは、**25565（Minecraft）を開け、22（SSH）は自分の IP からだけ**にする（`curl -s https://checkip.amazonaws.com` で自分の IP を確かめ、`<IP>/32` を指定）。**25575＝RCON は開けない**。
SSH 用のキーペアも用意する（無ければ `aws ec2 create-key-pair --key-name minecraft-arm --query KeyMaterial --output text > minecraft-arm.pem` → `chmod 600 minecraft-arm.pem`）。

控えるもの: サブネット（とその AZ）、セキュリティグループ（25565 が開いているもの。**25575＝RCON は開けない**）、
キーペアを使っているか、S3 のバケットと旧バックアップのキー、Minecraft の種類（Vanilla / Paper / Fabric / Forge など）とバージョン、MOD・プラグインの有無。

### 1. インスタンスのロールを作る

```bash
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
ZONE=<Route 53 のホストゾーン ID>
DNS_NAME=<mc.valolbeta.com など>
BUCKET=<旧バックアップの S3 バケット>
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
aws iam create-instance-profile --instance-profile-name minecraft-arm-instance
aws iam add-role-to-instance-profile --instance-profile-name minecraft-arm-instance --role-name minecraft-arm-instance
```

ロールが書けるタグは、`GameStatus`・`McVersion`・`McUpdateError`・`McWorlds`・`McWorldInfo`・`McWorld`・`McDiskFree`・`McDeleteWorld`・`McNewWorld` だけ。S3 は旧バックアップの `GetObject` だけ（**移行のときだけ使う**。移行が終わったら、ポリシーからその文を消してよい）。

（main にマージする前に流すときは、curl の URL の `main` をこのブランチ名にする。以下も同じ。）

### 2. 新しい arm64 のインスタンスを作る（永続スポット・中断時 stop）

旧サーバーの起動テンプレートは**変えない**（旧サーバーは `$Latest` で起動しているため）。テンプレートを使わずに作る。

```bash
SUBNET=<手順 0 のサブネット>
SG=<手順 0 のセキュリティグループ（22 は自分の IP からだけ）>
KEY=<手順 0 のキーペア名>
AMI=$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 \
  --query Parameter.Value --output text)
aws ec2 run-instances \
  --image-id "$AMI" --instance-type m7g.large \
  --subnet-id "$SUBNET" --security-group-ids "$SG" --key-name "$KEY" \
  --iam-instance-profile Name=minecraft-arm-instance \
  --metadata-options HttpTokens=required,HttpEndpoint=enabled,InstanceMetadataTags=enabled \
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

出てきた ID を `SPOT` に入れ、データの EBS に名前を付ける:

```bash
SPOT=i-...
VOL=$(aws ec2 describe-instances --instance-ids "$SPOT" \
  --query "Reservations[0].Instances[0].BlockDeviceMappings[?DeviceName=='/dev/sdf'].Ebs.VolumeId" --output text)
echo "$VOL"
aws ec2 create-tags --resources "$VOL" --tags Key=Name,Value=minecraft-arm-data Key=Backup,Value=minecraft-weekly   # Backup は DLM のスナップショットの対象の目印
```

`InstanceMetadataTags=enabled` は、`mc-prepare` がインスタンスのタグ（サイトの頼み事）を読むために要る。既存のインスタンスには、あとから足せる:

```bash
aws ec2 modify-instance-metadata-options --instance-id "$SPOT" --instance-metadata-tags enabled
```

ワールドが大きいとき（旧バックアップを展開して 8 GiB を超えそうなとき）は、`/dev/sdf` の `VolumeSize` を増やす（あとからでも `modify-volume` と `xfs_growfs` で増やせる。減らせない）。

### 3. セットアップ（インスタンスの中）

SSH で入る。停止のたびに公開 IP が変わるので、**DNS 名**で入る（`DNS_NAME` を入れる前は、その時の公開 IP でよい）。
ルートの EBS がそのままなので、IP が変わってもホスト鍵は同じ（`known_hosts` の警告は出ない）。

```bash
ssh -i minecraft-arm.pem ec2-user@<DNS 名 または 公開 IP>
```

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

サーバーの jar は**手で落とさない**。サイトの更新と同じ仕組み（`mc-prepare`）が、初回の起動で入れる。
旧サーバーと同じ（最新の）バージョンと、旧ワールドのフォルダ名（普通は `world`）をタグに付けてから、S3 の最新の旧バックアップを展開する。
旧サーバーで最後に遊んだあと（バックアップが上がったあと）のものを使う。

```bash
# CloudShell で（バージョンは olduserdata.sh と同じ最新版。例 1.21.4）
aws ec2 create-tags --resources "$SPOT" --tags Key=McTargetVersion,Value=<バージョン> Key=McTargetWorld,Value=<旧ワールドのフォルダ名。普通は world>

# インスタンスの中で
cd /srv/minecraft/server
# 旧バックアップを展開する（形式は olduserdata.sh の復元のところに合わせる。例は tar.gz）
aws s3 cp "s3://<バケット>/<旧バックアップのキー>" /tmp/old-world.tar.gz
sudo -u minecraft tar -xzf /tmp/old-world.tar.gz -C /srv/minecraft/server
echo 'eula=true' | sudo -u minecraft tee eula.txt
```

展開したあと `sudo systemctl start minecraft`（手順 5）で起動すると、`mc-prepare` が `McTargetVersion` の jar を Mojang から落として（sha1 を確かめて）入れ、`McTargetWorld` のワールドを開く。
旧ワールドには `.mc-settings`（難易度・ハードコア・ゲームモード）が無いので、そのときの `server.properties` の値で作られる。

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

（旧バックアップに `server.properties` が無いときは、`level-name=<旧ワールドのフォルダ名>` と RCON の設定だけ書いたものを自分で置く。`server.properties` が無いと `minecraft.service` は起動しない。）

### 5. 動作確認（旧サーバーは触らない）

```bash
sudo systemctl start minecraft
journalctl -u minecraft -f            # mc-prepare のログ（更新・ワールド）のあと、"Done (...)!" が出るまで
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
| 5 | DLM のスナップショットができる | ポリシーを作った翌週。すぐ確かめるなら、止めてから `aws ec2 create-snapshot --volume-id "$VOL"` → `aws ec2 describe-snapshots --owner-ids self --filters Name=volume-id,Values=$VOL`（⚠️ 手で作ったものは DLM が消さない。確かめたら `delete-snapshot` で消す） |
| 6 | 無人 15 分で止まる | `sudo rm /etc/minecraft/no-autostop` → だれも入らずに待つ → インスタンスが `stopped` になる。`journalctl -u minecraft-idle -b -1` |
| 7 | Web から最新版に更新できる | 古い版にしてから（`McTargetVersion` と同じ版で動いているときは更新ボタンが出ない）、サイトの管理者メニューで更新。`journalctl -u minecraft -b` に更新のログ、タグ `McVersion` が新しい版、`McUpdateError` が空 |
| 8 | ワールドの切り替え・作成・削除 | サイトで別のワールドを作る → 入れる → 停止 → 元のワールドに切り替えて起動 → 作ったほうを削除（今のワールドは削除できない）。`McWorlds` タグが変わる |
| 9 | 更新前のコピーから戻せる | [更新・ワールドを戻す](#更新ワールドを戻す) の手順を、テスト用のワールドで 1 回やってみる |

9 まで終わったら、`no-autostop` は消したままにする。

### 6. 切り替え

だれも遊んでいないときにやる。

1. 旧サーバーが止まっている（終了している）ことと、旧方式の最後のバックアップが S3 に上がっていることを確かめる。
   手順 4 のあとに旧サーバーで遊んでいたら、新しいほうで手順 4 の展開をやり直す（⚠️ 新しいほうのワールドを上書きする。新しいほうで遊んでいないことを確かめてから）。
   展開し直したワールドは `.mc-version` が古いままなので、次の起動で `pre-update/` にコピーされる（その分の空きが要る）。
2. VPS の IAM ポリシーを新しい版にする（[deploy/iam/README.md](../iam/README.md) の「ポリシーを新しい版にする」と `--dry-run`）。
   ここから旧サーバーはサイトから操作できない。
3. VPS の `/etc/serversystem/env` に足す（`EC2_LT_MINECRAFT` の行は残しても読まれない）:
   ```
   EC2_INSTANCE_MINECRAFT=<SPOT>
   ```
4. この変更（PR）を main にマージする → GitHub Actions が VPS にデプロイし、サービスを再起動する。
   （env を先に足しておかないと、新しい版は起動時に `EC2_INSTANCE_MINECRAFT` が無いと言って止まる。）
5. サイトの「起動」を押す → `pending` → `loading` → `ready`。サイトに出る接続先（DNS 名）で入れる。
6. 新しいインスタンスの `/etc/minecraft/env` に `DNS_NAME` と `HOSTED_ZONE_ID` を入れる（次の起動から、サイトを開いていなくても名前が合う）。
7. サイトの「停止」を押す → `closing` → `stopped`。インスタンスが**停止**（終了ではない）になっている。

戻すとき: IAM ポリシーを控えた版に戻し、VPS を前のリリースに戻す（GitHub Actions の Deploy を手動で流し、`release` に前のリリースのディレクトリ名を入れる）。新しいインスタンスは止めておけばよい。

### 7. 後片付け（⚠️ すべて削除。新しいほうで数回遊んで問題がなかったあとに）

1 つずつ、対象を確かめてから消す。

- 旧サーバーの起動テンプレート（`aws ec2 describe-launch-templates --launch-template-ids $LT` で名前を確かめる）
- 旧サーバー専用の AMI とスナップショット（自分で作ったものがあれば）
- 旧サーバー用のインスタンスロール（新しいロールとは別のもの）
- 旧方式の S3 のバックアップ（新しいほうのスナップショットが数世代たまってから。残しておいてもよい）と、インスタンスのロールの旧バックアップを読む文（`ReadOldBackupsForMigration`）
- VPS の `/etc/serversystem/env` の `EC2_LT_MINECRAFT` の行

---

## バックアップ（EBS スナップショット・週 1 回・4 世代）

データの EBS（ワールドを含む `/srv/minecraft` ぜんぶ）を、**DLM（Data Lifecycle Manager）**が週 1 回スナップショットにする。S3 へのバックアップはしない。
`Backup=minecraft-weekly` のタグが付いた EBS が対象。

```bash
# 1. データの EBS にタグを付ける（手順 2 で付けていれば不要）
aws ec2 create-tags --resources "$VOL" --tags Key=Backup,Value=minecraft-weekly

# 2. DLM のロール（アカウントに 1 回だけ。もうあるとエラーになるだけなので、そのまま進めてよい）
aws dlm create-default-role --resource-type snapshot

# 3. ポリシー（毎週・日本時間の 4:00＝UTC の 19:00・4 世代）
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
cat > dlm-policy.json <<'EOF'
{
  "ResourceTypes": ["VOLUME"],
  "TargetTags": [{"Key": "Backup", "Value": "minecraft-weekly"}],
  "Schedules": [
    {
      "Name": "weekly",
      "CopyTags": true,
      "TagsToAdd": [{"Key": "SnapshotCreator", "Value": "dlm-minecraft"}],
      "CreateRule": {"CronExpression": "cron(0 19 ? * SUN *)"},
      "RetainRule": {"Count": 4}
    }
  ]
}
EOF
aws dlm create-lifecycle-policy \
  --description "minecraft data volume weekly" --state ENABLED \
  --execution-role-arn "arn:aws:iam::$ACCOUNT:role/AWSDataLifecycleManagerDefaultRole" \
  --policy-details file://dlm-policy.json
aws dlm get-lifecycle-policies
```

（`cron(0 19 ? * SUN *)` は UTC なので、日本時間の毎週月曜 4:00。止まっていることが多い時間にしてある。）

- **料金のめやす**: スナップショットは変わったブロックだけを持つ。ワールドが 2 GB 前後なら、4 世代で月に数十セント（東京は $0.05/GB・月ほど。最初の 1 世代が 2 GB 分、あとは差分）。
- **動いている最中に取られたもの**は、電源を急に切ったときと同じ状態（クラッシュ時点の整合）。Minecraft は保存の途中で切られてもたいてい開けるが、確実に取りたいときは、止まっているときに `aws ec2 create-snapshot` を手で流す（⚠️ 手で作ったものは DLM が消さないので、不要になったら消す）。
- 作られたものの確認: `aws ec2 describe-snapshots --owner-ids self --filters Name=volume-id,Values=$VOL --query 'Snapshots[].{Id:SnapshotId,Time:StartTime,State:State}' --output table`

### スナップショットから戻す

データの EBS を**丸ごと**スナップショットの時点に戻す。

```bash
SNAP=<スナップショット ID>
AZ=$(aws ec2 describe-instances --instance-ids "$SPOT" --query 'Reservations[0].Instances[0].Placement.AvailabilityZone' --output text)
# 1. スナップショットから、同じ AZ に新しい EBS を作る
NEWVOL=$(aws ec2 create-volume --snapshot-id "$SNAP" --availability-zone "$AZ" --volume-type gp3 \
  --tag-specifications 'ResourceType=volume,Tags=[{Key=Name,Value=minecraft-arm-data-restored}]' --query VolumeId --output text)
aws ec2 wait volume-available --volume-ids "$NEWVOL"
# 2. インスタンスを止める
aws ec2 stop-instances --instance-ids "$SPOT" && aws ec2 wait instance-stopped --instance-ids "$SPOT"
# 3. ⚠️ 今のデータの EBS を外す（消さずに残す。戻した結果を確かめるまで取っておく）
aws ec2 detach-volume --volume-id "$VOL"
aws ec2 wait volume-available --volume-ids "$VOL"
# 4. 新しい EBS を /dev/sdf に付けて起動
aws ec2 attach-volume --volume-id "$NEWVOL" --instance-id "$SPOT" --device /dev/sdf
aws ec2 start-instances --instance-ids "$SPOT"
```

- ラベルが同じ `mcdata` なので、`/srv/minecraft` に自動でマウントされる。**ラベル `mcdata` の EBS を 2 つ同時に付けない**（どちらがマウントされるか決まらない）。古いほうは、先に外してから新しいほうを付ける。
- 確かめたあと、新しい EBS に `Name=minecraft-arm-data` と `Backup=minecraft-weekly` を付ける（`create-tags`）。古い EBS は `Backup` タグを外し、要らなければ消す（⚠️ `delete-volume`。消す前に ID を確かめる）。以降は `VOL=$NEWVOL` として読み替える。

## バージョンの更新とワールド

サイト（Web）から、Minecraft（Vanilla）のバージョンの更新と、ワールドの切り替え・作成・削除ができる。
サイトは SSH も SSM も使わず、**インスタンスのタグ**に頼み事を書く。止まっているインスタンスにも書けるので、起動の直前に `mc-prepare`（`ExecStartPre=+`）が読んで実行する。

| 操作 | 要るもの |
|---|---|
| 起動・停止・**既存のワールドに切り替えて起動** | 合言葉だけ |
| 最新版に更新・ワールドの新規作成・削除 | 合言葉＋**管理者パスワード** |

- **更新**: 停止中に「最新版に更新して起動」。`McTargetVersion` が入っている版と違えば、`mc-prepare` が Mojang の manifest からその版の `server.jar` を落とし（sha1 を確かめる）、入れ替える。Java の版が足りなければ更新せずに旧版のまま起動する（`McUpdateError`）。
- **ワールドの切り替え**: 停止中に選んで起動。そのワールドの難易度・ハードコア・ゲームモード（`<ワールド>/.mc-settings`）が `server.properties` に書かれる。
- **新規作成**: 名前・シード・難易度・ハードコア・ゲームモードを指定して起動。作ったあと `McNewWorld` は空になり、`level-seed` は次の起動で空に戻る。
- **削除**: 今使っているワールドと、次に使うワールドは消せない。**元には戻せない**（戻せるのは DLM のスナップショットからだけ）。動いていれば 1 分以内（`mc-idle-check`）、止まっていれば次の起動時に消える。消えるのは「`level.dat` か `.mc-settings` のあるフォルダ」だけで、名前は `[a-z0-9_-]{1,32}` に限る。
- **古いワールドを新しい版で開くとき**: そのワールドを `pre-update/<ワールド>/` に `rsync -a --delete` でコピーしてから開く（`<ワールド>/.mc-version` が今の版と違うとき）。空きが足りなければ**開かずに**元のワールドのまま起動し、`McUpdateError` に書く。コピーは各ワールド 1 世代。要らなくなったら `sudo rm -rf /srv/minecraft/pre-update/<名前>`。更新のたびに旧 `server.jar` も `pre-update/server.jar`（旧版は `server.jar.version`）に 1 世代だけ残る。

### タグ

値が空文字なら「無い」と同じ。サイトとインスタンスで、書く側が決まっている。

| キー | 書く人 | 値 |
|---|---|---|
| `GameStatus` | 両方 | `Booting` / `Online` |
| `McTargetVersion` | サイト | 次の起動で入れたい Minecraft のバージョン（例 `1.21.4`） |
| `McVersion` | インスタンス | 今入っているバージョン（起動のたびに書く） |
| `McUpdateError` | インスタンス | 更新・ワールドの操作ができなかった理由（短い英数字の文）。成功したら `""` |
| `McTargetWorld` | サイト | 次の起動で使うワールド名 |
| `McNewWorld` | サイト（管理者） | 新しく作る設定 `seed=<seed>/difficulty=<d>/hardcore=<0\|1>/gamemode=<g>`。作り終えたら `""` |
| `McDeleteWorld` | サイト（管理者） | 消してほしいワールド名（1 つ）。消し終えたら `""` |
| `McWorlds` | インスタンス | 置いてあるワールド名を `/` でつないだもの |
| `McWorldInfo` | インスタンス | `<名前>:<difficulty>:<0\|1>:<gamemode>` を `/` でつないだもの（256 文字を超えるなら名前だけ。設定が分からないワールドは空欄） |
| `McWorld` | インスタンス | 今使っているワールド名 |
| `McDiskFree` | インスタンス | データの EBS の空き（GB） |

ワールド名は `^[a-z0-9_-]{1,32}$`、シードは `^[-0-9A-Za-z_]{0,32}$`（空ならランダム）。
`mc-prepare` は、どこで失敗しても Minecraft を起動させる（終了コード 0）。ふだんの起動では `McTarget*` を消さない（空きが無くて起動できなかったときは、次に起動したときに実行される）。
サイト側の VPS の IAM（書けるタグのキー）は [`deploy/iam/README.md`](../iam/README.md) を見る。

### ログを見る

```bash
journalctl -u minecraft -b | grep mc-prepare     # 更新・ワールドの切り替え/作成/削除のログ
journalctl -u minecraft -f                       # 起動中のようす
aws ec2 describe-tags --filters "Name=resource-id,Values=$SPOT" "Name=key,Values=Mc*"   # CloudShell から（タグの一覧）
```

### 更新・ワールドを戻す

更新したあとで不具合があれば、更新前の jar とワールドのコピー（`/srv/minecraft/pre-update/`）から戻す。

1. 次の起動で再び更新されないよう、**先に** `McTargetVersion` を古い版にする（旧版は `/srv/minecraft/pre-update/server.jar.version` に書いてある）:
   `aws ec2 create-tags --resources "$SPOT" --tags Key=McTargetVersion,Value=<古い版>`
   ⚠️ これを忘れると、次の起動でまた最新版に更新される。
2. 起動して SSH で入り、Minecraft を止めてから戻す。自動停止されないよう `no-autostop` を作っておく:
   ```bash
   sudo touch /etc/minecraft/no-autostop
   sudo systemctl stop minecraft
   cd /srv/minecraft/server
   # ⚠️ 今の jar とワールドを上書きする。要るなら先に mv で別名にしておく
   sudo cp -p /srv/minecraft/pre-update/server.jar server.jar
   sudo rsync -a --delete /srv/minecraft/pre-update/<ワールド>/ /srv/minecraft/server/<ワールド>/
   echo <古い版> | sudo tee .mc-version
   echo <古い版> | sudo tee <ワールド>/.mc-version
   sudo chown -R minecraft:minecraft /srv/minecraft/server
   sudo systemctl start minecraft
   ```
3. `McTargetVersion` と `.mc-version` が同じなら、`mc-prepare` は何もしない。直ったら `sudo rm /etc/minecraft/no-autostop`。
   最新版に上げ直すときは、サイトの「更新」か、`McTargetVersion` を新しい版にする。

（スナップショットに戻すほうは [スナップショットから戻す](#スナップショットから戻す)。）

### ワールドを手で置く

SSH で `/srv/minecraft/server/<名前>/` に置く（名前は `[a-z0-9_-]{1,32}`。`level.dat` があること）。持ち主は `minecraft:minecraft` にする。

```bash
sudo mv ~/myworld /srv/minecraft/server/myworld
sudo chown -R minecraft:minecraft /srv/minecraft/server/myworld
```

次の起動で `mc-prepare` が一覧（`McWorlds`）に載せる。切り替えて開いたときに `.mc-settings` が無ければ、そのときの `server.properties` の値で作る。

## 運用メモ

- **SSH**: 停止のたびに公開 IP が変わるので、DNS 名で入る（`ssh -i minecraft-arm.pem ec2-user@<DNS 名>`）。
- **ログ**: `journalctl -u minecraft`、`journalctl -u minecraft-idle`、`journalctl -u minecraft-dns`。
- **作業中に止まらないようにする**: `sudo touch /etc/minecraft/no-autostop`（終わったら `sudo rm`）。
- **スポットの中断**: 2 分前の予告で `save-all flush` し、そのあと EC2 が止める（OS のシャットダウンで `stop` も流れる）。
  中断で止まったインスタンスは、空きが戻ると **EC2 が自動で起動し直す**ことがある。そのときも DNS は書き換わり、無人なら 15 分で止まる。
  中断で止まっている間は自分で起動できない（`IncorrectSpotRequestState`）ので、サイトは「空きがありません」と出す。空きが戻れば EC2 が起動し直す。
- **インスタンスタイプを変える**: 止めてから `aws ec2 modify-instance-attribute --instance-id $SPOT --instance-type '{"Value":"m7g.xlarge"}'`（arm64 のタイプだけ。x86 にはできない）。
- **⚠️ スポットのインスタンスを捨てるとき**: 先にスポットのリクエストをキャンセルする（`aws ec2 describe-instances --instance-ids $SPOT --query 'Reservations[0].Instances[0].SpotInstanceRequestId'` → `aws ec2 cancel-spot-instance-requests`）。
  キャンセルせずに終了すると、永続リクエストが新しいインスタンスを立ててしまう。データの EBS は `DeleteOnTermination=false` なので、終了しても残る（要らなければ別に消す）。
