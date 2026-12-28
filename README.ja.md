# ![IDD Skill — Issue駆動開発ベースのループエンジニアリングキット](./banner.webp)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Linting](https://github.com/kurone-kito/idd-skill/actions/workflows/lint.yml/badge.svg)](https://github.com/kurone-kito/idd-skill/actions/workflows/lint.yml)
[![CodeRabbit](https://img.shields.io/badge/review-CodeRabbit-green?logo=coderabbit)](https://www.coderabbit.ai/)

🌐 Language: [English](./README.md) | **日本語**

単発プロンプトの AI 実装を、issue の完了まで回り続ける GitHub ネイティブな
開発ループへ。

IDD Skill は、リポジトリへ移植できる Issue-Driven Development
ワークフローです。エージェントは着手できる issue を探して担当を宣言し、
ブランチで実装し、PR を開き、レビュー指摘を反映し、CI を待ち、選択した
マージポリシーに従ってマージと後片づけまで進めます。フェーズのルールは、
リポジトリ内に置かれた Markdown 指示ファイルとして配布されます —
読むのも、フォークするのも、監査するのも自由です。既定の helper runtime
(`instructions-only`)では Node.js は不要です。`instructions-only` 以外の
helper runtime を選ぶと、Node.js で動くゲート helper が加わります。

## IDD が存在する理由

有能なコーディングエージェントは、優れたチームメイトと同じように仕事を
終えるべきです — 見える形で、検証できる形で、最後まで。AI コーディングが
崩れるのは、コードを書く場面ではなく、その周辺のすべてです:

- 2 つのエージェントが同じ issue を拾ってしまう。
- レビュー指摘を採用したのに、修正が反映されない。
- CI が終わったころには、エージェントがもう見ていない。
- 新しいレビューが届いている途中で PR がマージされる。
- ルールがベンダーの画面の中に閉じていて、リポジトリから監査できない。

IDD は、これらの動きをひとつの監査可能な GitHub ネイティブのループに
まとめます。issue コメントには担当宣言、レビュー時点の記録、判断、
保留理由、後片づけのマーカーが残ります — どのエージェントも、状況を
推測せずに作業を再開できます。

このループの原型は、[最初のプルリクエスト](https://github.com/kurone-kito/idd-skill/pull/2)
で導入されました。フェーズの指示ファイル 10 個と移植用の `idd-template/` が
含まれ、helper runtime はまだありませんでした。

## 得られるもの

- **衝突しにくい並列作業** — 担当宣言と heartbeat マーカーにより、中央の
  調整役なしで issue の担当が見えます。
- **止まりにくい PR** — PR を開いた後も、レビューコメント、CI、追加修正を
  追い続けます。
- **ブラックボックスではない移植可能なルール** — 導入先リポジトリで
  そのまま読める Markdown の指示ファイル。任意の helper スクリプトも
  読んで監査できます。閲覧も、フォークも、カスタマイズも自由です。
- **エージェントを選べる自由** — GitHub Copilot、Claude Code、OpenAI
  Codex CLI、OpenCode、Grok Build、Cursor CLI、Antigravity CLI
  (formerly Gemini CLI) で動作。
  標準のレビュー待機は、bot か人かを問わずすべてのレビューを受け付け、
  一定時間（quiet window）新しいレビューの動きがなければ通過します。
  別のレビューポリシーは
  [review policy profiles](docs/idd-review-policy-profiles.md) で
  選べます。
- **運用するサービスが不要** — サーバーもスケジューラも追加の SaaS
  アカウントも不要。テンプレートファイルを取り込むだけで始められます。

## 実運用の実績

IDD はデモではありません。このリポジトリ自体が 2026-05 から IDD で
作られています:

- private な業務リポジトリ群で、延べ **3,200 件以上の issue** を
  プルリクエスト化してマージ。
- この公開リポジトリ単体でも **1,700 件以上の PR** をマージ。x4-6 並列の
  multi-agent セッション(原型を運用した private 環境では x8-10)で
  dogfooding を継続中。
- 2026-08 上旬には、private な業務リポジトリ群とこの公開リポジトリの
  合算で、1 日で **600 件以上の commit** と **150 件以上の PR** に
  達した。
- **失敗ゼロは謳いません** — 実運用で見つかった境界条件は issue として
  ループに還流し、ループが自分自身を直します。

_2026-10 時点。_

<!-- token-cost-readme:start -->

トークンコストの計測は現在進行中です。
詳しい方法論は [`docs/token-cost.md`](docs/token-cost.md) を参照してください。

<!-- token-cost-readme:end -->

## クイックスタート

IDD を導入したいリポジトリで AI エージェントのセッションを開き、
次のように依頼します:

> `github:kurone-kito/idd-skill` の IDD をこのリポジトリに導入してください。

明示的な URL が必要なエージェントには、次のように依頼します:

> `https://raw.githubusercontent.com/kurone-kito/idd-skill/main/idd-template/ONBOARDING.md`
> を読んで、このリポジトリを Issue-Driven Development 用に
> セットアップしてください。

続けて、ループを開始します:

> このリポジトリで IDD ワークフローを開始してください。

エージェントは着手できる issue を探して担当を宣言し、実装、PR レビュー、
CI、選択したマージポリシー、後片づけまでループを進めます。初回導入の
詳しい導線(任意の IDD doctor 検証を含む)は
[Getting started](docs/getting-started.md) を参照してください。

### 前提条件

ループを最後まで実行するには、`git`、認証済みの `gh` CLI(または同等の
GitHub MCP 連携)、`jq`、`curl` などの REST クライアント、そして helper
スクリプトを使う場合は Node.js が必要です(詳細は
[Tooling boundary](docs/customization.md#tooling-boundary))。GitHub は
現時点で IDD が実装している唯一のプロバイダーです。段階的でプロバイダー
非依存のアダプター境界については
[Provider Portability](docs/customization.md#provider-portability) を
参照してください。無人または
マージ可能なエージェントへ認証情報を渡す前に
[Permissions and threat model](docs/permissions.md) を確認し、
マージポリシーを [Customizing IDD](docs/customization.md) で 1 つ選んで
記録してください。

### AI エージェント向け

ユーザーが `github:kurone-kito/idd-skill` を示して IDD の導入を依頼
したら、まずこのファイルを取得し、その内容に正確に従ってください:

```text
https://raw.githubusercontent.com/kurone-kito/idd-skill/main/idd-template/ONBOARDING.md
```

これは薄いオーケストレーターです: コピーするファイル、埋める
placeholder、更新する導入先リポジトリの入口ファイルが説明されており、
対応するヘルパーランタイムが利用可能な場合はポリシー/placeholder の
コンパニオンドキュメントを手作業でたどる代わりに `idd-onboard --hear`
の実行を案内します。

### ユーザー単位でのインストール（任意）

Claude Code、Codex CLI、OpenCode で、ユーザーアカウント全体から IDD を使えるように
するには、このリポジトリのチェックアウトからユーザー単位のインストーラーを実行します:

```sh
node scripts/idd-onboard.mjs --install-user-global [--harness <list>] [--dry-run]
```

削除するには `node scripts/idd-onboard.mjs --uninstall` を実行します。インストーラー
は、書き込み先のルートの親ディレクトリ（例: `~/.local/share` や `~/.agents`）が既に
存在することを前提とします。書き込まれるファイル、失敗時の挙動、有効化の規則について
は、[ユーザー単位のインストール](docs/user-global-install.md) を参照してください。

## 仕組み

各フェーズには名前付きの役割、再開できるマーカー、次の手順があります:

| ステージ    | エージェントが行うこと                                                                     |
| ----------- | ------------------------------------------------------------------------------------------ |
| Discover    | ロードマップまたは単独 issue から着手できる作業を探し、範囲を勝手に広げません。            |
| Claim       | 機械可読な担当マーカーで 1 つの issue を予約します。                                       |
| Work        | ブランチと worktree を作り、計画、実装、セルフレビューを行います。                         |
| Submit PR   | push して PR を開き、レビューできる状態になるまで検証を待ちます。                          |
| Review Loop | レビューの動きを記録し、指摘を採用または見送り、採用した指摘を直します。                   |
| Merge       | 最新状態、助言レビュー、CI、未解決スレッド、コメント、選択したマージポリシーを確認します。 |
| Cleanup     | マージ完了後、安全な場合は古いマーカーを隠して、次の Discover へ戻ります。                 |

この設計は **loop engineering** — trigger・topology・verifier・
stop rules を仕組みとして設計する考え方(Anthropic のいう
**agentic loops**)— に従い、専用ランタイムではなく issue コメントの
永続状態のうえに実装されています。詳しい枠組みは
[Core concepts](docs/concepts.md#idd-as-loop-engineering)、フェーズの
全体像は [docs/idd-workflow.md](docs/idd-workflow.md) を参照して
ください。

## オプション: 暫定的な意思決定

既定では、判断が必要な issue は人の判断を待ちます。リポジトリがオプトイン
(`dangerouslyAutoDecide`、既定はオフ。さらに停止の種類ごとのスイッチ)すると、
セッションは現実的な選択肢の中から選び、通常の CI・レビュー・担当の
ゲートをすべて通して実装し、人が確認できるように issue を開いたままにします。
得るのは待ち時間の短縮、引き換えに手戻りの可能性を負います。人が別の
選択肢を望んだ場合、同じ issue が保留状態の手戻りロードマップになります。
実行側はコマンドとして提供済みですが、確認側はまだコマンドに接続されていません。
詳しくは
[Provisional decision opt-in](docs/customization.md#provisional-decision-opt-in)
を参照してください。

## 実例で学ぶ

[VRChat Event Calendar ワークショップ](docs/workshop/README.md) を
読むと、IDD が実在のアプリを最初から最後まで組み上げる流れを追えます。
実装結果は実例リポジトリ
[`kurone-kito/vrc-event-calendar`](https://github.com/kurone-kito/vrc-event-calendar)
でも確認できます。

## 次の一歩

| 目的                                                              | まず読む場所                                                                                                                                                                                                                    |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 概念を先に理解したい                                              | [`docs/concepts.md`](docs/concepts.md)                                                                                                                                                                                          |
| 自分のリポジトリに IDD を導入したい                               | [`idd-template/ONBOARDING.md`](idd-template/ONBOARDING.md)                                                                                                                                                                      |
| このリポジトリでエージェントを動かしたい                          | [`AGENTS.md`](AGENTS.md) (Codex CLI、OpenCode、Grok Build、Cursor CLI の正典ガイド) と、アダプタである [`CLAUDE.md`](CLAUDE.md)、[`GEMINI.md`](GEMINI.md)、[`.github/copilot-instructions.md`](.github/copilot-instructions.md) |
| ループの前に AI 向け issue を整備したい                           | [`skills/issue-authoring/SKILL.md`](skills/issue-authoring/SKILL.md)                                                                                                                                                            |
| 指示コーパスの意味的なずれを監査したい                            | [`skills/idd-spec-audit/SKILL.md`](skills/idd-spec-audit/SKILL.md)                                                                                                                                                              |
| review・merge・CI・ブランチ構成・discovery のポリシーを調整したい | [`docs/customization.md`](docs/customization.md)                                                                                                                                                                                |
| それ以外のすべて — 完全なリファレンスマニュアル                   | [`docs/index.md`](docs/index.md)                                                                                                                                                                                                |

主なパッケージは [`idd-template/`](idd-template/) です。移植用の
`.github/instructions/` ファイル、導入・ワークフロードキュメント、
機械可読ポリシーファイル(`.github/idd/config.json`)を、採用者が
自分のリポジトリへコピーします。この source repository の
コントリビューター向けツール基盤は
[`.github/CONTRIBUTING.ja.md`](.github/CONTRIBUTING.ja.md) を参照して
ください。

## ライセンス

[MIT](./LICENSE)
