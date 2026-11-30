# VPS 用の IAM ユーザー `serversystem-vps`

Rust（`Ec2Backend`）が使う AWS の権限。考え方は [11 の「AWS の IAM ユーザー」](../../document/renewal/11_vps_operations.md#iam)。
`serversystem-vps-policy.json` は、リポジトリが公開なので、アカウント ID などを**置き換え前の文字**で書いてある。
作るときに CloudShell で置き換える。

Minecraft は「永続スポットの停止/起動」の方式（[deploy/minecraft/README.md](../minecraft/README.md)）。
サイトはインスタンスを**新しく作らず、終了もしない**。起動・停止と、指示用のタグ（`GameStatus`・`McTargetVersion`・`McTargetWorld`・`McNewWorld`・`McDeleteWorld`）の書き換えだけをする。

| 置き換える文字 | 入れる値 |
|---|---|
| `ACCOUNT_ID` | AWS のアカウント ID（12 桁） |
| `HOSTED_ZONE_ID` | Minecraft の DNS 名を管理している Route 53 のホストゾーン ID（VPS の `ROUTE53_HOSTED_ZONE_ID` と同じ。`Z...`）。DNS を書き換えないなら `UpsertMinecraftRecord` の文ごと消す |
| `MINECRAFT_DNS_NAME` | Minecraft につなぐ名前（VPS の `MINECRAFT_DNS_NAME` と同じ。小文字・末尾の `.` なし。例 `mc.valolbeta.com`） |

各文の意味:

| Sid | 許すこと |
|---|---|
| `DescribeInstances` | インスタンスの一覧（リソースで絞れない操作） |
| `StartStopMinecraftOnly` | `ServerSystem=minecraft` のタグが付いたインスタンスの起動・停止だけ。**終了（terminate）と新規作成（run）はできない** |
| `TagGameStatusAndWorld` | そのインスタンスの `GameStatus`（起動の前に `Booting` に戻すため）・`McTargetVersion`（最新版に更新）・`McTargetWorld`（ワールドの切り替え）・`McNewWorld`（作成）・`McDeleteWorld`（削除の予約）のタグを書くことだけ。`ServerSystem` や `Name` のタグは書き換えられないので、ほかのインスタンスを操作の対象に入れることはできない |
| `UpsertMinecraftRecord` | そのホストゾーンの `MINECRAFT_DNS_NAME` の A レコードを UPSERT することだけ（`ForAllValues` の条件で、ほかの名前・ほかの種類・削除はできない）。止めて起動し直すたびに変わる公開 IP を、いつもの名前に反映するため |

Lightsail を操作する権限は付けない。

## 旧方式（起動テンプレートから one-time スポットを起動・終了）からの差分

| 旧 Sid | 新 |
|---|---|
| `DescribeInstances` | そのまま |
| `RunFromMinecraftTemplate` | **消した**（新しく作らない） |
| `TagOnLaunchOnly` | **消した**。かわりに `TagGameStatusAndWorld`（旧名 `TagGameStatusOnly`。書けるタグのキーを増やした） |
| `TerminateMinecraftOnly` | **消した**。かわりに `StartStopMinecraftOnly`（終了はできない） |
| `PassGameServerRole` | **消した**（インスタンスを作らないので、ロールを渡すこともない） |
| `UpsertMinecraftRecord` | そのまま |

条件のタグを `Name=minecraft` から `ServerSystem=minecraft` に変えたのは、移行の間、旧サーバー（`Name=minecraft`）と新サーバーを取り違えないため。
新しいインスタンスには `ServerSystem=minecraft` を付け、`Name` は `minecraft-arm` などにする。旧ポリシーのままのサイトは新しいインスタンスを見つけられず、終了もできない。

## ポリシーを新しい版にする（CloudShell・東京リージョン）

[移行手順](../minecraft/README.md)の「切り替え」のときに流す。**この版にすると、旧サーバー（起動テンプレートからの起動・終了）はサイトから操作できなくなる。**
curl は main のファイルを取るので、この変更が main にマージされてから流す（マージ前に流すときは、ブランチの raw URL にする）。
管理ポリシーは最大 5 版まで。いっぱいなら、古い版を `aws iam list-policy-versions` で確かめてから `aws iam delete-policy-version` で消す（消す前に、どの版かを確かめる）。

```bash
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
ZONE=Z0123456789ABC          # VPS の ROUTE53_HOSTED_ZONE_ID と同じ値
DNS_NAME=mc.valolbeta.com    # VPS の MINECRAFT_DNS_NAME と同じ値
curl -fsSL https://raw.githubusercontent.com/odamag/valol-serverSystem/main/deploy/iam/serversystem-vps-policy.json \
  | sed -e "s/ACCOUNT_ID/$ACCOUNT/g" -e "s/HOSTED_ZONE_ID/$ZONE/g" -e "s/MINECRAFT_DNS_NAME/$DNS_NAME/g" > policy.json
# DNS を書き換えないときだけ:
# jq 'del(.Statement[] | select(.Sid == "UpsertMinecraftRecord"))' policy.json > p && mv p policy.json
grep -E 'ACCOUNT_ID|HOSTED_ZONE_ID|MINECRAFT_DNS_NAME' policy.json || echo 置き換え済み

# 今の既定の版を控えておく（戻すときに使う）
aws iam get-policy --policy-arn "arn:aws:iam::$ACCOUNT:policy/serversystem-vps" --query Policy.DefaultVersionId --output text

aws iam create-policy-version --policy-arn "arn:aws:iam::$ACCOUNT:policy/serversystem-vps" \
  --policy-document file://policy.json --set-as-default
```

戻すとき: `aws iam set-default-policy-version --policy-arn ... --version-id <控えた版>`。

ユーザーをまだ作っていないとき（初めて作る）は、`create-policy-version` のかわりに次を流す:

```bash
aws iam create-policy --policy-name serversystem-vps --policy-document file://policy.json
aws iam create-user --user-name serversystem-vps
aws iam attach-user-policy --user-name serversystem-vps --policy-arn "arn:aws:iam::$ACCOUNT:policy/serversystem-vps"
aws iam create-access-key --user-name serversystem-vps
```

最後のコマンドが出す `AccessKeyId` と `SecretAccessKey` は、この画面でしか見られない。
VPS の `/etc/serversystem/env` の `AWS_ACCESS_KEY_ID`・`AWS_SECRET_ACCESS_KEY` に入れ、`sudo systemctl restart serversystem`。
CloudShell の `policy.json` は消してよい（秘密は入っていない）。

## `--dry-run` で確かめる（VPS のキーで）

CloudShell で、VPS のキーを**その場の変数だけ**に入れて流す（`aws configure` には保存しない）。

```bash
export AWS_ACCESS_KEY_ID=<VPS のキー> AWS_SECRET_ACCESS_KEY=<VPS の秘密> AWS_SESSION_TOKEN=
aws sts get-caller-identity --query Arn --output text   # .../user/serversystem-vps と出る
SPOT=i-...   # 新しいスポットのインスタンス
```

| # | コマンド | 期待する結果 |
|---|---|---|
| 1 | `aws ec2 describe-instances --dry-run` | `DryRunOperation`（許されている） |
| 2 | `aws ec2 start-instances --dry-run --instance-ids $SPOT` | `DryRunOperation` |
| 3 | `aws ec2 stop-instances --dry-run --instance-ids $SPOT` | `DryRunOperation` |
| 4 | `aws ec2 create-tags --dry-run --resources $SPOT --tags Key=GameStatus,Value=Booting` | `DryRunOperation` |
| 4b | `aws ec2 create-tags --dry-run --resources $SPOT --tags Key=McTargetVersion,Value=1.21.4 Key=McTargetWorld,Value=world Key=McNewWorld,Value=seed=/difficulty=normal/hardcore=0/gamemode=survival Key=McDeleteWorld,Value=old` | `DryRunOperation`（指示用の 5 つのキーは書ける） |
| 5 | `aws ec2 create-tags --dry-run --resources $SPOT --tags Key=Name,Value=x` | `UnauthorizedOperation`（上の 5 つ以外のタグ。インスタンスが書く `McVersion` なども書けない） |
| 6 | `aws ec2 terminate-instances --dry-run --instance-ids $SPOT` | `UnauthorizedOperation`（終了はできない） |
| 7 | `minecraft` 以外のインスタンスがあれば `aws ec2 stop-instances --dry-run --instance-ids <その ID>` | `UnauthorizedOperation` |

終わったら `unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN` で CloudShell 自身の権限に戻す。

`UnauthorizedOperation` になるはずのところで止まらない、または `DryRunOperation` になるはずのところで `UnauthorizedOperation` になったときは、
エラーに付く `Encoded authorization failure message` を `aws sts decode-authorization-message --encoded-message <文字列>`（CloudShell 自身の権限で）で読み、ポリシーを直す。

EBS を KMS のカスタマー管理キーで暗号化しているときは、起動に `kms:CreateGrant` などが要る。既定の `aws/ebs` キーなら要らない。
