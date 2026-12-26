# hook-reminder

後回しにした作業を、終わるまで Claude Code のステータスライン（入力欄の下の行）に出し続けるスキルです。Claude Code 専用です（Codex・Antigravity などでは使えません）。

```text
🔔 PHP パッチ適用（12/19 まで あと1日）：受注管理・在庫管理のサーバーに、PHP の最新パッチをあて…
🔔 単価置換の流し直し（12/25 まで あと7日）：【注意】下見は作り直さない｜本番で単価の置き換えを…
　終わったら「PHP パッチ適用のリマインド、完了した」のように伝えてください
```

- 「あとで直すので、リマインドに入れといて」と頼むと、作業の中身を 1 行にまとめて、ステータスラインに出します。返答と一緒に流れていかないので、作業が終わるまで目に入り続けます。
- 作るときに締切日を聞きます（内容が渡されていなければ、内容も一緒に聞きます）。名前と期限は、ふだんは黄色、期限まで 3 日以内は赤（上の 1 行目）、期限を過ぎたら赤地に白で出ます。
- 「本番では動かさない」のような取り返しのつかない注意は、名前のすぐ後ろに【注意】として赤地に白で出します。本文が長くても、端末の幅が狭くても見えます。
- 「〇〇のリマインド、完了した」と伝えると外れます。1 件も無くなると、ステータスラインの設定も外します。

## 必要なもの

- Claude Code
- Node.js：リマインドの読み書きと、ステータスラインの表示に使います（v24 で動作を確かめています）。
- ほかのステータスラインを使っていないこと：`~/.claude/settings.json` の `statusLine` を使うためです。ほかのステータスラインが設定されているときは、上書きせずに止まります。

Windows 11 で動作を確かめています。macOS・Linux では、まだ確かめていません。

## インストール

[skills](https://github.com/vercel-labs/skills) コマンドで入れます。

```bash
npx skills add fernbrook-labs/hook-reminder -g -a claude-code
```

- `-g`：ユーザー単位で入れます（すべてのプロジェクトで使えます）。このスキルはユーザー共通の `~/.claude/settings.json` を書き換えるので、ユーザー単位で入れてください。
- `-a claude-code`：Claude Code にだけ入れます。ほかのエージェントでは使えないので、選ばないでください。
- 入る場所は `~/.claude/skills/hook-reminder` です。
- 入れたあと、Claude Code を起動し直すと使えるようになります。

skills コマンドは、匿名の利用データを送ります。送りたくないときは、環境変数 `DISABLE_TELEMETRY=1` を付けて実行してください。

### skills コマンドを使わずに入れる

リポジトリを取ってきて、`skills/hook-reminder` フォルダーを `~/.claude/skills/` の下に写します。

macOS・Linux・Git Bash：

```bash
git clone --depth 1 https://github.com/fernbrook-labs/hook-reminder.git /tmp/hook-reminder
mkdir -p ~/.claude/skills
cp -R /tmp/hook-reminder/skills/hook-reminder ~/.claude/skills/
rm -rf /tmp/hook-reminder
```

Windows の PowerShell：

```powershell
git clone --depth 1 https://github.com/fernbrook-labs/hook-reminder.git "$env:TEMP\hook-reminder"
New-Item -ItemType Directory -Force "$env:USERPROFILE\.claude\skills" | Out-Null
Copy-Item -Recurse "$env:TEMP\hook-reminder\skills\hook-reminder" "$env:USERPROFILE\.claude\skills\hook-reminder"
Remove-Item -Recurse -Force "$env:TEMP\hook-reminder"
```

## 使い方

Claude Code に、ふだんの言葉で頼みます。

```text
受注管理の E2E テストで見つかった不具合をあとで直すので、リマインドに入れといて
```

- 依頼や渡したファイルから「何を・どこに・いつまでに」を拾って、名前と本文の案を作ります。
- 期限を言っていなければ、作る前に「いつまでに終わらせますか？」と聞きます。「期限なし」も選べます。
- 作ると、ステータスラインに出る行を見せて報告します。

終わったら、リマインドの名前で伝えます（名前が「E2E 不具合の修正」のとき）。

```text
E2E 不具合の修正のリマインド、完了した
```

そのほかの頼み方：

| したいこと | 頼み方の例 |
|---|---|
| 一覧を見る（ステータスラインで切れた本文も全文で） | リマインドの一覧を見せて |
| 期限を延ばす・文言を直す | E2E 不具合の修正の期限を 12/25 に延ばして |
| 一部だけ終わったので、残りに直す | BUG-01 と BUG-02 は直したので、リマインドを直して |

`/hook-reminder` に続けて頼んでもかまいません。`/hook-reminder` だけで呼ぶと、「何を、いつまでに終わらせますか？」と聞きます。会話の中に、あとに回した作業がはっきり出ていれば、それをもとに名前と本文の案を見せて、その内容でよいかと締切日を聞きます。

- ステータスラインには、期限の近い順に 3 件まで出します（4 件目からは「ほか N 件」）。外し方の行には、期限のいちばん近いリマインドの名前を例に出します。
- 端末の幅に収まらない本文は、後ろを「…」で切ります。全文は一覧で見られます。
- 初めてリマインドを作るときは、`~/.claude/settings.json` を書き換えてよいか、確認が出ることがあります。
- 表示されないときは、「リマインドの一覧を見せて」と頼んでください。最後の行に、ステータスラインの設定の状態（「表示：あり」か、直し方つきの「警告」）が出ます。

## 仕組み

リマインドを作ると、次の 2 つのファイルが変わります。どちらも、スキルのスクリプト（`scripts/reminder.js`）が読み書きします。手で直さないでください。

| ファイル | 中身 |
|---|---|
| `~/.claude/hook-reminder/reminders.json` | リマインドの一覧 |
| `~/.claude/settings.json` | 1 件目を作ったときに `statusLine` を足し、1 件も無くなったら外します。ほかの設定はそのまま残し、書き換える前の中身を `settings.json.bak-hook-reminder` に控えます。 |

- ステータスラインは、セッションを始めたときと、返答が終わるたびに描き直されます。期限までの日数も、そのときに数え直します。
- リマインドを足す・直す・外す処理は、Claude Code の中から動かしたときだけ動きます（Claude Code が付ける環境変数 `CLAUDECODE=1` で見分けます）。ほかのツールから動かすと、そのツールではなく Claude Code の設定が書き換わってしまうためです。

## 更新と削除

```bash
npx skills update hook-reminder -g   # 最新にする
```

削除するときは、先にリマインドをすべて外してから（ステータスラインの設定も外れます）、スキルを消します。

1. Claude Code で「リマインドを全部外して」と頼みます。
2. スキルを消します。

   ```bash
   npx skills remove hook-reminder -g
   ```

3. 一覧のフォルダー `~/.claude/hook-reminder` は残ります。要らなければ消してください。

リマインドを残したままスキルを消したときは、`~/.claude/settings.json` の `statusLine`（`reminder.js statusline` を動かすもの）を手で消してください。

skills コマンドを使わずに入れたときは、`~/.claude/skills/hook-reminder` フォルダーを消してから入れ直すと更新、消すだけで削除になります。

## 中身

```text
skills/hook-reminder/
├── SKILL.md            手順（リマインドの書き方・外し方・報告の形）
└── scripts/
    └── reminder.js     一覧と settings.json の読み書き、ステータスラインの表示
```

## ライセンス

[MIT](LICENSE)
