<p align="center">
  <img src="assets/superagent-mascot.webp" width="320" alt="omp-superagent — 보라색 π 모양의 슈퍼히어로 에이전트">
</p>

<h1 align="center">omp-superagent</h1>

<p align="center">
  <strong>메신저에서 하나의 OMP·AGY 헤드와 대화하고, 필요한 작업만 독립적인 저장소·주제 레인으로 나눕니다.</strong>
</p>

<p align="center">
  Discord·Telegram·Slack에서 <a href="https://github.com/can1357/oh-my-pi">oh-my-pi</a>나 <a href="#superagy">Google Antigravity</a>로 코딩과 프로젝트 작업을 합니다.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/omp-superagent"><img alt="npm 버전" src="https://img.shields.io/npm/v/omp-superagent?label=npm&labelColor=180724&color=9c4ffb&logo=npm&logoColor=white"></a>
  <a href="https://github.com/dbc-hbin/omp-superagent/actions/workflows/ci.yml?query=branch%3Amain"><img alt="main 브랜치 CI" src="https://img.shields.io/github/actions/workflow/status/dbc-hbin/omp-superagent/ci.yml?branch=main&label=ci&labelColor=180724"></a>
  <a href="LICENSE"><img alt="MIT 라이선스" src="https://img.shields.io/github/license/dbc-hbin/omp-superagent?labelColor=180724&color=dc44e7"></a>
  <a href="https://bun.sh"><img alt="Bun 1.4.4 이상" src="https://img.shields.io/badge/bun-%E2%89%A51.4.4-57e6fb?labelColor=180724&logo=bun&logoColor=white"></a>
</p>

<p align="center">
  <a href="#빠른-시작"><strong>빠른 시작</strong></a> ·
  <a href="#superagy"><strong>superagy</strong></a> ·
  <a href="DESIGN.md"><strong>설계</strong></a> ·
  <a href="docs/OPERATIONS.md"><strong>운영</strong></a> ·
  <a href="config.example.json"><strong>설정 예제</strong></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>한국어</strong>
</p>

## 주요 기능

- **헤드와 주제별 레인.** 헤드는 직접 답하고 작업할 수 있습니다. OMP와 Antigravity(AGY)를 헤드·레인별로 선택하며, 각 레인은 독립적인 저장소·네이티브 세션·모델을 유지합니다. 레인이 열린 스레드에서도 사용자는 헤드와 대화합니다.
- **메신저 연결과 모델 실행 분리.** Gateway가 요청을 저장하고 단일 조정기와 헤드의 수명을 관리합니다. 세션·도구·인증·실행은 선택한 순정 OMP 또는 AGY가 맡습니다. 헤드를 바꿔도 조정기와 기존 레인은 유지됩니다.
- **로컬 또는 [SSH 워커](#원격-워커-추가)에서 레인 실행.** AGY 레인은 현재 로컬에서, OMP 레인은 로컬과 SSH 워커에서 실행합니다. 전용 키(forced command)나 Tailscale SSH 같은 평소 SSH 접속으로 연결합니다. 설정된 모든 소유자는 같은 신뢰된 운영자로 취급합니다. 멀티테넌트 서비스나 OS 샌드박스가 아닙니다.

## 아키텍처

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture.ko-dark.svg">
  <img src="assets/architecture.ko.svg" width="100%" alt="메신저는 Gateway에 연결됩니다. 헤드는 요청을 처리하고 독립 레인에 작업을 맡기며, 레인은 결과를 헤드에 보고합니다.">
</picture>

## 빠른 시작

### 1. 처음 설치

**이미 설치했다면** [업데이트 절차](docs/OPERATIONS.md#기존-설치-업데이트)를 따르세요. 실제 소유 정보를 기록하고 해당 프로세스의 정상 종료를 확인한 뒤 파일을 교체하세요. 새 CLI로 업데이트 전 실행 중이던 Gateway만 다시 시작하세요. 종료 요청의 수락 응답만으로는 충분하지 않습니다.

macOS(Apple Silicon) 또는 Linux(arm64·x64)와 [Bun 1.4.4 이상](https://bun.sh)이 필요합니다. Superagent는 `PATH`에 이미 있는 [순정 `omp`](https://github.com/can1357/oh-my-pi#install)를 사용하며, OMP CLI를 따로 설치하거나 버전을 고정하지 않습니다. 모델 제공자 인증은 OMP에서 설정하세요.

```sh
bun add --global --trust omp-superagent
omp-sa --help
```

`bun pm bin --global`의 출력 경로를 `PATH`에 추가하세요. Bun이 `PATH`에 있으면 `npm install --global omp-superagent`도 사용할 수 있습니다. npm 패키지에는 네이티브 실행 파일이 포함됩니다. 소스 빌드는 [운영 가이드](docs/OPERATIONS.md)를 참고하세요.

### 2. 설정과 자격 증명

[Discord·Telegram·Slack 앱](docs/OPERATIONS.md#2-플랫폼별-앱과-접근-범위) 중 사용할 플랫폼을 준비한 뒤 실행하세요.

```sh
omp-sa setup --config ./config.local.json
```

설정 중에는 봇이나 모델이 시작되지 않습니다. `config.local.json.env`에는 토큰이 소유자 전용 권한으로 평문 저장되므로 공유하지 마세요. 최종 저장 전에 봇 프로필 사진과 OMP 메모리 설정의 변경 여부를 확인하세요.

카카오톡은 [직접 운영하는 브리지](docs/kakao-bridge-protocol.md)로만 연결합니다. 비공식 자동화라 카카오 계정이 제한될 수 있습니다. 설정 블록은 설정 파일에 직접 추가하세요.

### 3. 진단 후 명시적으로 시작

```sh
omp-sa doctor --config ./config.local.json
omp-sa start --config ./config.local.json
omp-sa status --config ./config.local.json
```

`doctor`는 메신저에 로그인하지 않고 로컬 설정을 검사합니다. `start`는 설정된 모든 플랫폼에 연결하며, `status`는 Gateway 연결과 HEAD의 작업 준비 상태를 구분합니다.

## 사용 방법

| 할 일 | 채팅에 보낼 내용 |
| --- | --- |
| 작업 시작 또는 이어가기 | 헤드에게 요청을 일반 메시지로 보내고 같은 작업 주제에서 이어갑니다. |
| 작업 경로 지정 | 첫 줄에 `cwd: /절대/경로`를 적습니다. |
| Discord·Slack 스레드에서 작업 분리 | "로그인 오류는 이 채널에 새 스레드를 만들어서 조사해 줘." `/new <요청>`이나 Slack의 `!new <요청>`도 쓸 수 있습니다. |
| 기존 PR 작업 설정 변경 | 등록한 Discord·Slack 부모 채널에서 설정된 소유자 계정으로 "`dbc-hbin/omp-superagent`의 새 PR은 리뷰하고 안전한 수정까지만 해 줘. 병합은 하지 마."라고 요청합니다. 대상이 모호하면 헤드가 어떤 작업인지 묻습니다. |
| 레인 상태 확인 또는 일시정지 | 작업 주제에서 `/status` 또는 `/stop`을 보냅니다. 재개는 `/resume`입니다. |

명령 목록은 `/help`에서 확인하세요. 모델 선택, 사용량 리셋, 승인, 예약 작업, 안전한 종료는 [운영 가이드](docs/OPERATIONS.md#4-명령과-일상-사용)에 정리되어 있습니다. Discord [음성채팅](docs/discord-voice.md)은 기본적으로 꺼져 있습니다.

## <img src="assets/antigravity-logo.png" width="32" align="absmiddle" alt="">superagy

<p align="center">
  <img src="assets/superagy.webp" width="640" alt="같은 궤도에 떠 있는 Google Antigravity 로고와 Superagent의 보라색 π 마스코트">
</p>

Google Antigravity(AGY)를 헤드로 쓰거나 로컬 레인 하나에만 작업을 맡길 수 있습니다.

1. [Antigravity CLI](https://antigravity.google/download#antigravity-cli)를 설치하고 Superagent의 `PATH`에 `agy`를 추가하세요. Superagent를 실행하는 계정으로 `agy login`을 실행하세요.
2. 채팅에 `/head agy`를 보내세요. Slack에서는 `!head agy`를 씁니다. 헤드가 현재 작업을 마치고 전환을 알리면 평소처럼 요청을 보내세요.
3. OMP로 돌아가려면 `/head omp`를 보내세요. Slack에서는 `!head omp`를 씁니다. 기존 레인의 엔진은 바뀌지 않습니다.

한 작업만 AGY에 맡기려면 "새 AGY 레인에서 로그인 오류를 조사해 줘."라고 요청하세요. 작업 앞에 `engine: agy`를 한 줄로 적어도 됩니다. 헤드가 AGY여도 새 레인의 기본 엔진은 OMP입니다.

<details>
<summary>AGY 명령어, 메모리와 세션 복구</summary>

Superagent는 [ACP](https://antigravity.google/docs/cli/acp/)로 연결합니다. 지원 범위와 복구 조건은 [OMP·AGY 구현 문서](docs/design/agy-engines.md)를 참고하세요.

AGY의 `/model`·`/effort`는 해당 세션이 제공하는 모델·사고 수준을 사용합니다. OMP 프리셋, `/fast`, 수동 `/compact`는 OMP 전용입니다. AGY 헤드에서는 작업이 끝난 뒤 `/restart`를 보내세요. 새 헤드는 기존 AGY 세션과 모델·사고 수준이 일치하는지 확인한 뒤 작업을 받습니다. 결과가 불확실한 요청은 재연결이나 엔진 전환으로 자동 반복하지 않습니다.

AGY 헤드와 레인의 작업 기록은 설정된 Mnemopi 저장소에 자동으로 남으며, AGY도 `memory_search`·`memory_read`로 검색하고 읽을 수 있습니다. `memory_status`로 저장소와 동기화 상태를 확인합니다. 별도 헤드 없이 OMP의 공개 기억 SDK를 사용하며, 기존 프로필 설정과 bank 범위를 따릅니다. 저장 응답을 잃으면 확인이 필요한 상태로 남기고 자동으로 중복 저장하지 않습니다.

AGY에서도 원래 요청의 첨부 지시를 확인해 결과 파일을 보낼 수 있습니다. 내부 PR·실패 알림은 기존 보고 경로로 전달하고, 판단이 필요한 내부 질문은 원래 선택지 카드로 사용자에게 보여줍니다.

</details>

## 원격 워커 추가

[SSH 워커 등록 절차](docs/OPERATIONS.md#원격-워커-추가)를 따르세요. 메신저 토큰은 Gateway가 사용하며 레인·원격 워커의 실행 환경에서 제외합니다.

## 문서와 출처

- 운영 가이드: [한국어](docs/OPERATIONS.md) · [English](docs/OPERATIONS.en.md)
- [설계와 구조도(영문)](DESIGN.md) · [설정 예제](config.example.json) · [개발자 검증](docs/OPERATIONS.md#6-개발자-검증)
- [릴리스 노트 및 다운로드](https://github.com/dbc-hbin/omp-superagent/releases)
- [oh-my-pi](https://github.com/can1357/oh-my-pi)를 기반으로 [omp-superkit](https://github.com/dbc-hbin/omp-superkit)을 사용합니다. [@Momentum96](https://github.com/Momentum96)의 [Discord 멘션·답글 필터 기여](https://github.com/dbc-hbin/omp-superagent/pull/29)와 [원격 레인](https://github.com/dbc-hbin/omp-superagent/pull/30)·[워커 등록](https://github.com/dbc-hbin/omp-superagent/pull/32)·[GUI 워커](https://github.com/dbc-hbin/omp-superagent/pull/33) 제안에 감사드립니다. 배포판은 GUI 런처가 아닌 SSH 워커를 사용합니다.
- [MIT 라이선스](LICENSE) · [서드파티 고지](THIRD_PARTY_NOTICES.md)
