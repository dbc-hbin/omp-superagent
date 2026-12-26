<p align="center">
  <img src="assets/superagent-mascot.webp" width="320" alt="omp-superagent — a purple pi-shaped superhero agent">
</p>

<h1 align="center">omp-superagent</h1>

<p align="center">
  <strong>One OMP or AGY head in your messenger. Independent sessions for work that needs its own context.</strong>
</p>

<p align="center">
  Connect Discord, Telegram, and Slack to <a href="https://github.com/can1357/oh-my-pi">oh-my-pi</a> or <a href="#superagy">Google Antigravity</a>
  for coding and project work from chat.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/omp-superagent"><img alt="npm version" src="https://img.shields.io/npm/v/omp-superagent?label=npm&labelColor=180724&color=9c4ffb&logo=npm&logoColor=white"></a>
  <a href="https://github.com/dbc-hbin/omp-superagent/actions/workflows/ci.yml?query=branch%3Amain"><img alt="CI on main" src="https://img.shields.io/github/actions/workflow/status/dbc-hbin/omp-superagent/ci.yml?branch=main&label=ci&labelColor=180724"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/dbc-hbin/omp-superagent?labelColor=180724&color=dc44e7"></a>
  <a href="https://bun.sh"><img alt="Bun 1.4.4 or later" src="https://img.shields.io/badge/bun-%E2%89%A51.4.4-57e6fb?labelColor=180724&logo=bun&logoColor=white"></a>
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="#superagy"><strong>superagy</strong></a> ·
  <a href="DESIGN.md"><strong>Design</strong></a> ·
  <a href="docs/OPERATIONS.en.md"><strong>Setup &amp; operations</strong></a> ·
  <a href="config.example.json"><strong>Configuration</strong></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.ko.md">한국어</a>
</p>

## What it does

- **Work directly or split by topic.** Talk to HEAD in the main conversation or a work thread. Choose OMP or Antigravity (AGY) for HEAD and individual lanes. Each lane keeps its own repository, native session, and model; HEAD relays its progress and results in the work topic.
- **Keep chat connected without keeping a model busy.** Gateway persists intake and owns one coordinator plus HEAD's lifecycle. The selected stock OMP or AGY engine owns native sessions, tools, authentication, and execution. Switching HEAD preserves the coordinator and existing lanes.
- **Run lanes locally or on an [enrolled SSH worker](#add-a-remote-worker).** AGY lanes are currently local; OMP lanes support local and SSH execution, through a dedicated forced-command key or your ordinary SSH login (such as Tailscale SSH). All configured owners are treated as one trusted operator. This is not a multitenant service or an OS sandbox.

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <img src="assets/architecture.svg" width="100%" alt="Messengers connect to the Gateway. HEAD handles requests and coordinates independent lanes, which report back to HEAD.">
</picture>

## Quick start

### 1. First install

**Already installed?** Follow the [update procedure](docs/OPERATIONS.en.md#update-an-existing-installation): capture live owners, stop the verified processes before replacing files, and restart only previously running Gateways using the upgraded CLI. A shutdown ACK alone is not enough.

Use macOS (Apple silicon) or Linux (arm64 or x64) and [Bun 1.4.4+](https://bun.sh). Superagent uses the [stock `omp`](https://github.com/can1357/oh-my-pi#install) already on your `PATH`; it does not install or pin the OMP CLI. Authenticate your model provider in OMP.

```sh
bun add --global --trust omp-superagent
omp-sa --help
```

Put the output of `bun pm bin --global` on `PATH`. You can also use `npm install --global omp-superagent` with Bun on `PATH`. The npm package includes the native binaries; for source builds see the [operations guide](docs/OPERATIONS.en.md).

### 2. Configure

Prepare a [Discord, Telegram, or Slack app](docs/OPERATIONS.en.md#2-platform-apps-and-access), then run:

```sh
omp-sa setup --config ./config.local.json
```

Setup does not start bots or models. Keep `config.local.json.env` private: it stores tokens in plaintext with owner-only permissions. Review the final confirmation for avatar changes and any OMP memory setting change.

KakaoTalk works only through a [bridge you run yourself](docs/kakao-bridge-protocol.md); it is unofficial automation and can put the Kakao account at risk. Add its block to the configuration manually.

### 3. Start

```sh
omp-sa doctor --config ./config.local.json
omp-sa start --config ./config.local.json
omp-sa status --config ./config.local.json
```

`doctor` runs local checks without signing in to messengers. `start` connects all configured platforms; `status` distinguishes a connected Gateway from a ready HEAD.

## Working from chat

| What you want | What to send |
| --- | --- |
| Start or continue work | Send an ordinary message to HEAD; follow up in the same work topic. |
| Choose an exact workspace | Put `cwd: /absolute/path` on the first line. |
| Split work in a Discord or Slack thread | "Start a separate thread in this channel to investigate the login failure." You can also use `/new <request>` or Slack's `!new <request>`. |
| Change an existing PR job | In the original allowed Discord or Slack parent channel, ask as the configured owner: "For `dbc-hbin/omp-superagent`, review new PRs and fix safe issues, but don't merge." HEAD asks which job if the target is unclear. |
| Inspect or pause work | `/status` shows HEAD and the bound lane. `/stop` prioritizes HEAD work on this route; `/stop <lane-id>` pauses that lane. Use `/resume` to continue a paused lane. |

Use `/help` for commands. See the [operations guide](docs/OPERATIONS.en.md#4-commands-and-daily-use) for model selection, usage resets, approvals, scheduling, and safe shutdown. [Discord voice](docs/discord-voice.md) (Korean guide) is optional and off by default.

## <img src="assets/antigravity-logo.png" width="32" align="absmiddle" alt="">superagy

<p align="center">
  <img src="assets/superagy.webp" width="640" alt="The Google Antigravity logo and Superagent's purple π mascot in orbit">
</p>

Use Google Antigravity (AGY) for HEAD or just one local lane.

1. Install the [Antigravity CLI](https://antigravity.google/download#antigravity-cli) on Superagent's `PATH`. Run `agy login` as the user who runs Superagent.
2. Send `/head agy` in chat (`!head agy` on Slack). Once HEAD finishes its current work and confirms the switch, send your request as a normal message.
3. To switch back, send `/head omp` (`!head omp` on Slack). Existing lanes keep their engines.

For one local lane, ask HEAD: "Use AGY in a new lane to investigate the login failure." The `engine: agy` line before the task is optional. New lanes default to OMP even when HEAD uses AGY.

<details>
<summary>AGY commands, memory, and session recovery</summary>

Superagent connects through [ACP](https://antigravity.google/docs/cli/acp/). See [OMP and AGY engines](docs/design/agy-engines.md) for supported behavior and recovery limits.

AGY `/model` and `/effort` use the options advertised by its native session. OMP presets, `/fast`, and manual `/compact` are OMP-only. With AGY HEAD, send `/restart` after work settles. The replacement verifies the same AGY session, model and thought level before accepting work. Reconnection or engine switching never automatically repeats an uncertain request.

AGY HEAD and lanes automatically retain settled work observations in the configured Mnemopi banks and can search/read those memories through `memory_search` and `memory_read`. `memory_status` reports availability and synchronization. This uses the public OMP memory SDK without another HEAD; native profile settings and bank boundaries remain effective. A missing write acknowledgment is held for inspection, never automatically repeated.

AGY can return result files using the original owner's attachment directive. Restricted internal PR/failure notices use the existing report path, and internal lane questions reach the owner on their original choice card.

</details>

## Add a remote worker

Follow the [SSH worker enrollment guide](docs/OPERATIONS.en.md#add-a-remote-worker). Gateway uses messenger credentials; lane and remote-worker environments exclude those tokens.

## Documentation & credits

- Operations: [English](docs/OPERATIONS.en.md) · [한국어](docs/OPERATIONS.md)
- [Design and architecture](DESIGN.md) · [Configuration example](config.example.json) · [Developer verification](docs/OPERATIONS.en.md#6-developer-verification)
- [Release notes and downloads](https://github.com/dbc-hbin/omp-superagent/releases)
- Built on [oh-my-pi](https://github.com/can1357/oh-my-pi) with [omp-superkit](https://github.com/dbc-hbin/omp-superkit). Thanks to [@Momentum96](https://github.com/Momentum96) for the [Discord addressing contribution](https://github.com/dbc-hbin/omp-superagent/pull/29) and proposals on [remote lane parity](https://github.com/dbc-hbin/omp-superagent/pull/30), [worker enrollment](https://github.com/dbc-hbin/omp-superagent/pull/32), and [GUI workers](https://github.com/dbc-hbin/omp-superagent/pull/33). The shipped worker uses SSH, not a GUI launcher.
- [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
