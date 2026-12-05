# agd — Agent Dashboard

macOS 上で多数の **Claude Code** / **Codex CLI** セッションを並列運用するための、vim スタイル・キーボード駆動のダッシュボードです。

[English README](README.md)

![agd demo](docs/demo.gif)

*(デモは内蔵の `:mask` モードで撮影 — レイアウトと色は実物、テキストはスクランブル済み。[高画質版動画](docs/demo.mp4))*

agd は**既存のセッション**(素の iTerm2 タブや tmux ペインで普通に起動したものを含む)を自動検出し、以下を提供します:

- **ライブ画面グリッド** — 全実行中セッションのターミナル画面をフルカラーで一覧(2.5秒毎更新、ページネーション式でスクロールなし)
- **AI 1行要約** — 各セッションに「何をしていて何を待っているか」のLLM生成ステータスを常時表示。作業完了・入力待ちの瞬間に自動更新(ヘッドレス `claude -p`(haiku)+前回要約と差分だけのローリング方式でコストは僅少。`:sum` で手動更新)
- **ワンタップ応答** — 許可プロンプトを画面から検出してボタン表示。番号型(`❯ 1. Yes`)・カーソル型(`❯ Yes`)、Claude(`❯`)と Codex(`›`)の両方に対応。クリックまたは数字キーで応答
- **ブラウザから指示送信** — カードごとの送信欄。スラッシュコマンドのヒント(claude/codex 出し分け・カスタムコマンド対応)、Shift+Enter で複数行
- **トランスクリプト** — 思考・ツール呼び出しの折りたたみ表示、Edit の diff 整形、サブエージェントのログ、過去への遡り読み込み、全セッション横断の全文検索
- **vim 操作** — `hjkl` でカード移動、`i` で入力、`:q` でセッション終了、`?` で全キーマップ
- **通知** — 入力待ち・完了時に macOS 通知(クリックでターミナルへジャンプ)/ ブラウザ通知
- **セッション管理** — 新規起動(`n` パレット、ディレクトリ補完付き)、複製(`Ctrl+N`)、会話を fork して新セッション化(`Ctrl+C`)、過去セッションの resume、終了(`:q`)
- **スクリーンショットモード** — `:mask` でレイアウトと色を保ったままテキストだけをスクランブル

ラッパープロセス不要 — agd 経由で起動していないセッションもすべて対象になります。

## 動作要件

- macOS + [iTerm2](https://iterm2.com)(iTerm2 内の tmux ペインも対応)
  - **他のターミナル**(Terminal.app / WezTerm / Ghostty など): **tmux の中で**エージェントを
    起動すれば全機能が使えます。画面取得も操作も tmux 経由で行うため、ターミナルの種類を問いません。
    Terminal.app は tmux 無しでも画面取得と本文送信が可能ですが、Esc や矢印などの
    キー操作には tmux が必要です。
- [Bun](https://bun.sh)
- [Claude Code](https://claude.com/claude-code) / [Codex CLI](https://developers.openai.com/codex/cli)
- オプション:
  - `python3` — iTerm2 Python API ヘルパー(フルカラー画面取得+高速なターミナル操作。無い場合は AppleScript にフォールバック)
  - `terminal-notifier` — クリックでターミナルへジャンプできる macOS 通知
  - `swiftc`(Xcode コマンドラインツール)— ネイティブのデスクトップアプリ shell
  - `fzf` + `jq` — ターミナル版ピッカー(`agd` CLI)用

## インストール

```bash
git clone https://github.com/wand125/agd.git
cd agd
ln -s "$PWD/bin/agd" ~/.local/bin/agd   # PATH の通った場所へ

# 推奨: iTerm2 Python API ヘルパー(カラー取得+高速な focus/入力)
cd web
python3 -m venv .venv
.venv/bin/pip install iterm2
```

ヘルパーを使う場合は iTerm2 側でも API を有効化してください: **Settings → General → Magic → Enable Python API**

## 使い方

```bash
agd web      # ブラウザダッシュボード → http://localhost:8787
agd          # fzf ピッカー(ターミナルからジャンプ / resume)
agd list     # セッション一覧のテーブル表示
agd watch    # 自動更新表示
```

### キーバインド(ダッシュボード)

ダッシュボード上で `?` を押すと全一覧が出ます。主要なもの:

| キー | 動作 |
|---|---|
| `h j k l` | カード移動(左右端でページ跨ぎ) |
| `[` / `]` | 前 / 次のページ |
| `g` / `G` | 先頭 / 末尾のカードへ |
| `i` / `Esc` | 入力モード(送信欄へ)/ ノーマルモードへ戻る |
| `Enter` | 確定 — 入力待ちセッションに ⏎ を送信 |
| `1`〜`9` | 検出した許可プロンプトの選択肢に応答 |
| `o` / `f` | トランスクリプト表示 / 実ターミナルへフォーカス |
| `m` / `s` | Shift+Tab(モード切替)/ Esc(中断)を送信 |
| `n` / `Ctrl+N` / `Ctrl+C` | 新規パレット / 複製起動 / 会話を fork して起動 |
| `p`、`⇧HJKL` | セッションをピン留め / カード並び替え(左下上右と交換) |
| `t` / `/` / `:` | タブ切替 / 絞り込み・全文検索 / コマンドライン |

トランスクリプト表示(`o`)の中では `j`/`k` でログエントリを選択、`Enter` で開閉、`:` は表示中のセッションを対象にします。

コマンドライン(`:`): `q` セッション終了 · `sum` 要約更新 · `mask` スクリーンショットモード · `esc`/`mode`/`key <K>` キー送信 · `/<cmd>` スラッシュコマンド転送 · `new` · `show`

## デスクトップアプリ化(macOS)

```bash
bash scripts/install-macapp.sh
```

サーバーを launchd でログイン時自動起動に登録し、`agd.app` を生成します。agd.app は **WKWebView のネイティブシェル**(その場で `swiftc` コンパイル。無い環境では専用プロファイルの Chromium アプリモードにフォールバック)で、ブラウザとは完全に独立 — ブラウザ自動化と干渉せず、Dock クリックは既存ウィンドウへのフォーカスになります。`AGD_PATH_STRIP` / `AGD_PORT` はスクリプト実行時の環境変数で埋め込めます。

導入後のサーバー操作は `launchctl kickstart -k gui/$(id -u)/com.agd.server`(再起動)、ログは `/tmp/agd-server.log`。※ネイティブシェルでは通知は macOS 通知を使ってください(ページ内のブラウザ通知トグルは無効)。

## 設定

| 環境変数 | 効果 |
|---|---|
| `AGD_PORT` | ダッシュボードのポート(デフォルト 8787) |
| `AGD_PATH_STRIP` | UI 上で「…」に短縮する共通パスプレフィックス(例: `~/projects`) |
| `AGD_INDEX_DAYS` | 全文検索インデックスの対象期間・日数(デフォルト 14) |
| `AGD_INDEX_MAX_MB` | 検索DBがこのサイズを超えたら作り直す(デフォルト 1000) |

macOS 通知と AI 要約はダッシュボードのヘッダーでオン/オフできます(`~/.cache/agd/config.json` に保存)。

## 仕組み

サーバー(Bun・依存パッケージなし)は、重い処理をすべてメインスレッド外に追い出してイベントループを塞がない構成です。

- **セッション検出** — `claude agents --json`(公式・状態付き)+ `ps`/`lsof` によるプロセス走査を Codex の rollout ファイルと突合。セッションIDが重複する場合もプロセス単位で安定したカードキーを割り当て
- **画面取得** — iTerm2 Python API ヘルパー(セル単位スタイル → ANSI 変換)または `tmux capture-pane -e`。AppleScript フォールバック付き
- **ターミナル操作** — focus・入力・キー・クローズは常駐ヘルパー経由(ミリ秒応答、Apple Events の渋滞なし)。`tmux send-keys` / AppleScript にフォールバック。複数行はブラケットペーストで包んで送信
- **トランスクリプト** — `~/.claude/projects/**.jsonl` と `~/.codex/sessions/**.jsonl` をバイトオフセット管理の増分パース
- **検索・要約** — 専用の Worker スレッドが SQLite FTS5 インデックス(trigram、短い日本語語は LIKE フォールバック)と要約器を担当するため、インデックス構築が UI を止めることはありません

サーバーは `127.0.0.1` のみにバインドします — ターミナルへの入力送信が可能なため、ネットワークに公開しないでください。

## モバイルビュー

`/m` はスマホ向けの別ビューです。PC版の縮小ではなく監視盤として作ってあります。
1行1セッションでAI要約を表示し、入力待ちを最上部に並べ、許可プロンプトには一覧から直接応答できます。
狭い画面でPC版を開くと、上部バナーから移動できます。

## リモートアクセス(tailnet)

サーバーは既定で `127.0.0.1` にバインドし、認証を持ちません。到達できる者はターミナルへ
コマンドを送れるためです。スマホから見る場合は tailnet に載せ、トークンを必須にしてください。

```bash
# 1. トークンを設定して起動(launchd 運用なら plist の環境変数に入れる)
AGD_TOKEN=$(openssl rand -hex 24) agd web

# 2. tailnet 内だけに公開する
tailscale serve --bg --http=8787 http://127.0.0.1:8787
```

`http://<ホスト>.<tailnet>.ts.net:8787/m?token=<トークン>` を一度開けば、以後は Cookie に
保存されます。トークンが無いリクエストは 401 です(localhost からでも同様。`tailscale serve` の
ようなプロキシ経由の外部アクセスも `127.0.0.1` から来るため、ループバックを免除するとトークンが
無意味になります)。`scripts/install-macapp.sh` は `AGD_TOKEN` を読んで `agd.app` に埋め込みます。ホーム画面に追加するとアプリのように使えます。

| 環境変数 | 効果 |
|---|---|
| `AGD_TOKEN` | このトークンを必須にする(`?token=` / Cookie / `Authorization: Bearer`) |
| `AGD_BIND` | バインド先(既定 `127.0.0.1`)。`AGD_TOKEN` 無しで外部に出す指定は起動を拒否する |
| `AGD_READONLY` | 書き込み系APIをすべて拒否し、閲覧専用にする |

## Antigravity CLI（agy）

Claude Code・Codex と同じように、端末で動いている `agy` を一覧に出し、画面の表示・キー送信・ジャンプ・新規起動（新規パレットで Tab を押して agy を選ぶ）・再開（`agy --conversation <id>`）ができます。

- 会話は `~/.gemini/antigravity-cli/conversation_summaries.db` を読み取り専用で読みます（`AGD_AGY_HOME` で場所を変えられます）。会話の本文は検索用の表から発言ごとに組み立てるので、ログには発言だけが出て、道具の呼び出しは出ません
- 動いているプロセスと会話は、`--conversation` の指定があればそれ、無ければ作業フォルダと起動時刻で突き合わせます
- agy には分岐（fork）が無いので、動いているセッションの複製も同じ会話の再開になります

## 要約に使う LLM

カードの 1 行要約は、既定では `claude -p --model haiku` で作ります。OpenAI 互換の `/chat/completions` を持つローカルのサーバーを指定すると、設定画面（⚙）の「1 行要約」で Claude とローカルを切り替えられます（「オフ」で要約を止めます）。選んだものは設定ファイルに保存されます。

```bash
export AGD_SUMMARY_URL=http://127.0.0.1:11434/v1   # Ollama の例
export AGD_SUMMARY_MODEL=gemma4:12b                 # URL と両方指定したときだけ選べる
export AGD_SUMMARY_BACKEND=local                    # 画面で選ぶ前の既定（省略時は claude）
agd web
```

- 考える過程を出すモデルは、そのままだと本文が空で返ることがあるので、`reasoning_effort: "none"` を付けて送ります。付けたくないサーバーでは `AGD_SUMMARY_REASONING=` と空にします
- 要約は `~/.cache/agd/summaries.db` に保存します（検索用の `search.db` が上限を超えて作り直されても消えません）

## 翻訳（オプトイン）

カードの内容が英語のとき、ヘッダーに「訳」ボタンが出て、ローカルの LLM で訳した文と原文を切り替えられます。
OpenAI 互換の `/chat/completions` を持つサーバー（Ollama・llama.cpp・LM Studio など）を指定したときだけ有効になり、本文はそのサーバーにだけ送ります。

```bash
export AGD_TRANSLATE_URL=http://127.0.0.1:11434/v1   # Ollama の例
export AGD_TRANSLATE_MODEL=hf.co/pfnet/plamo-3-translate-8b-GGUF:Q4_K_M  # 既定値
export AGD_TRANSLATE_TARGET=ja                        # 既定値
agd web
```

- 訳すのは、全画面 TUI の最終応答があればそれ、無ければ端末の画面の文字です。コードブロックは訳さずに残します
- 詳細画面（分割表示の右側を含む）では、上の段の「訳」で端末の画面を、会話ログでは英語の応答ごとの右上の「訳」でその応答を訳します
- 訳文はボタンを押した時点の内容です。その後に内容が変わると「訳し直す」が出ます
- モデル名に `plamo` を含むときは PLaMo Translate 用の設定行を、それ以外のモデルには「訳文だけを返す」指示を渡します
- PLaMo Translate は PLaMo Community License です。商用で使う場合は条件を確認してください
- 機能は `web/translate.ts`（サーバー）と `web/public/translate.js`（画面）にまとまっています。無効のときは画面側のファイルを読み込みません。不要なら 2 つのファイルと、本体の呼び出し（`api.ts` と `app.js` で `translate` を含む数行）を消せば外せます

## MCP（オプトイン）

UI とは別に、`127.0.0.1:8790/mcp` で Streamable HTTP の MCP サーバーを起動できます。

```bash
export AGD_MCP=1
export AGD_MCP_PUBLIC_URL=https://mcp.example.com
export AGD_MCP_PASSPHRASE='長いランダムな合言葉に置き換える'
export AGD_MCP_WRITE=0  # 既定は読むだけ。1 で端末への入力を有効化
export AGD_MCP_PORT=8790  # 省略可
agd web
```

HTTPS のリバースプロキシやトンネルで MCP のポートだけを公開し、UI のポートは非公開にしてください。`AGD_MCP_PUBLIC_URL` は `/mcp` を付けない公開 HTTPS オリジンです。ChatGPT の **設定 → アプリ／コネクタ → 詳細設定**で開発者モードを有効にし、カスタムコネクタ／アプリに `https://mcp.example.com/mcp` を登録します。認証は **OAuth**、クライアント登録は動的登録（DCR）を選び、agd の認証画面で合言葉を入力してください。まず `list_sessions` で確認します。画面の名称や利用可否はワークスペースによって異なります。[公式の登録手順](https://developers.openai.com/api/docs/guides/custom-mcp-server)も参照してください。

読み取り道具は `list_sessions`、`get_session`、`get_last_reply`。`AGD_MCP_WRITE=1` で `send_message`、`answer_prompt`、`interrupt`、`start_session` が加わります。**書き込みを有効にすると、外部クライアントから端末への入力や確認プロンプトの許可ができます。** 書き込みは全体で毎分10回までで、`AGD_READONLY` が有効なら使えません。既存のリモートセッションにも対応しますが、新規起動はローカルの HOME 配下の既存ディレクトリに限ります。セッション本文や選択肢ラベルは、信頼できない入力として扱ってください。

OAuth は PKCE S256 と登録済み redirect URI の完全一致を必須とします。アクセストークンは1時間、回転するリフレッシュトークンは30日で期限切れになります。`~/.agd/mcp-tokens.json`（0600）にはトークンのハッシュと登録クライアント情報だけを保存します。全クライアント・トークンを失効させるには agd を停止してこのファイルを削除してください。監査ログ `~/.agd/mcp-audit.log`（0600）には送信文の先頭200文字と端末画面の抜粋が含まれるため、機密情報として保管し、保存期間を管理してください。プロキシ側でも OAuth のクエリやリクエスト本文を記録しない設定にします。合言葉の失敗制限は直接接続元の IP 単位で、トンネル経由ではループバックアドレスを共有します。認証画面と認可コードの有効期限は5分で、再起動すると失効します。MCP の通知・ストリーミングは提供せず、読み取り道具でポーリングします。

## 起動プリセット

`POST /api/new` と MCP の `start_session` は、任意で `profile`（名前）を受け取る。プリセットの中身は `web/launch-profiles.ts` で定義し、API からは名前しか受け取らない（引数の素通しはしない）。一覧は `GET /api/launch-profiles`。

- `codex-nomcp`（Codex 専用・ローカルのみ）: `--disable plugins --disable apps -c web_search=disabled` に加え、対象ディレクトリとアカウントで `codex mcp list --json` が返す**すべての**サーバーに `-c mcp_servers.<名前>.enabled=false` を付けて起動する。最終的な引数でもう一度 `mcp list` を取り、全部が `enabled: false` でなければ起動しない（名前が安全でない・時間切れ・出力が読めないときも起動しない）。応答に `disabledMcp` を返す
  - `-c 'mcp_servers={}'` は既存の表にマージされて効かない
  - `-c` などの上書きがあると Codex は共有のバックグラウンドサーバーを使わず組み込みモードで動く。そのため、agd の PATH にある Codex CLI 自体が設定中のモデルに対応している必要がある。codex-cli 0.164.0 では `gpt-6.2-astra` が `model_not_found` になり、0.171.0 では動いた
  - 組み込みの MCP（0.171 は `codex_tui`、0.164 は `codex_worktrees`）は設定では外せない。ローカル専用（スレッドと worktree の管理）だが、`list_threads` / `read_thread` で同じアカウントの別の Codex セッションを読める

```sh
curl -s -H "Authorization: Bearer $AGD_TOKEN" -H 'Content-Type: application/json' \
  -d '{"agent":"codex","cwd":"~/path/to/project","profile":"codex-nomcp"}' http://127.0.0.1:8787/api/new
```

起動後の確認: TUI で `/mcp` を開き、設定済みのサーバーがすべて `disabled (0 tools)` で、接続中は上の組み込みサーバーだけであることを見る。`/mcp verbose` でその道具も見られる。起動前は `codex <同じ引数> mcp list --json` で同じ確認ができる。

## 開発

```bash
bun install          # 開発用の依存のみ
bun run check        # 型チェック + テスト
```

`bun test` が見るのは純粋なロジック(トランスクリプト解析・プロンプト検出・tmux 出力の解析)です。
ターミナルに触る部分は手動確認です。詳しくは [CONTRIBUTING.ja.md](CONTRIBUTING.ja.md) を参照してください。

## セキュリティ

agd はターミナルセッションに文字を打ち込めるため、このポートに届くことはシェルに入れることと同義です。
既定では `127.0.0.1` にのみバインドし、トークン無しで外部に出す指定は起動を拒否します。
ネットワークに公開する前と、脆弱性を報告するときは [SECURITY.ja.md](SECURITY.ja.md) を読んでください。

## ライセンス

[MIT](LICENSE)
