[English](README.md) | [한국어](README.ko.md)

# NAS Copilot Desk

**리눅스 서버나 NAS에서 실행되는 코딩 에이전트를 모바일 PWA와 데스크톱에서 안전하게 통제하는 셀프호스팅 컨트롤 플레인 — 사전 실행 승인 방화벽, Git Worktree 격리, Tailscale 유닉스 소켓 격리, 공식 AI 어댑터 7종을 지원합니다.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)](Dockerfile)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](tsconfig.base.json)
[![CI: Node 24 & Docker](https://img.shields.io/badge/CI-Node%2024%20%2B%20Docker%20Hardening-2ea44f)](.github/workflows/ci.yml)

<p align="center">
  <img src="docs/assets/mobile-approval-demo.gif" alt="모바일 PWA 사전 실행 승인 방화벽 데모" width="380" />
</p>

<details>
<summary><strong>데스크톱 워크벤치 &amp; 모바일 방화벽 스크린샷 보기</strong></summary>

<table>
  <tr>
    <td width="68%" align="center">
      <img src="docs/assets/desktop-workbench.png" alt="NAS Copilot Desk 데스크톱 워크벤치" />
      <br />
      <sub><strong>데스크톱 워크벤치</strong> — 세션 레일, 실시간 도구·Diff 타임라인, 승인 제어, 우측 인스펙터</sub>
    </td>
    <td width="32%" align="center">
      <img src="docs/assets/mobile-firewall.png" alt="NAS Copilot Desk 모바일 사전 실행 승인 방화벽" />
      <br />
      <sub><strong>모바일 PWA</strong> — 풀스크린 타임라인과 집중형 사전 실행 승인 시트</sub>
    </td>
  </tr>
</table>

</details>

---

## 왜 NAS Copilot Desk인가요?

모바일에서 SSH와 `tmux`로 장시간 실행되는 코딩 에이전트를 감독하다 보면 네트워크 전환 시 세션이 끊기고, 좁은 화면에서는 Diff를 확인하기 어려우며, 자리를 비운 사이 에이전트가 파괴적인 셸 명령이나 검토되지 않은 `git push`를 실행할 위험이 생깁니다.

NAS Copilot Desk는 불안정한 원격 터미널 대신 개인 리눅스 서버나 NAS 위에서 동작하는 강화된 단일 운영자용 웹·PWA 컨트롤 플레인을 제공합니다.

- **사전 실행 승인 방화벽:** 모든 셸 명령, 파일 변경, `git push`는 실행 직전 일시 정지되며 위험 등급·작업 디렉터리·정확한 명령문을 확인한 뒤 승인하거나 거부할 수 있습니다.
- **세션별 Git Worktree 격리:** 깨끗한 Git 저장소는 세션마다 독립된 브랜치와 워크트리로 분리해 원본 체크아웃을 보호하고 여러 에이전트를 안전하게 병렬 실행합니다.
- **노출 포트 없는 프라이빗 인그레스:** 백엔드는 유닉스 도메인 소켓(또는 로컬 루프백)에만 바인딩되며, 테일넷 전용 **Tailscale Serve**와 **GitHub OAuth PKCE** 이중 인증 뒤에 숨습니다. 공유기 포트 포워딩, Tailscale Funnel, 원시 ACP TCP 리스너, Docker 소켓 노출이 전혀 없습니다.
- **자격 증명은 서버 내부에만 보관:** CLI 인증 토큰, API 키, 빌드 캐시, 저장소 파일은 서버 밖으로 나가지 않으며 브라우저 페이로드와 로그에서도 마스킹됩니다.
- **모바일 감독에 최적화된 운영 흐름:** 설치형 PWA, 현재 화면을 벗어나지 않고 여러 세션에 응답·승인하는 Remote Inbox, 분리된 Origin의 Preview Hub(`:8443`), 되돌릴 수 있는 숨김 Ref 기반 Git 체크포인트, Review & Ship PR/병합 게이트, 메타데이터 전용 Web Push 알림을 하나로 묶었습니다.

---

## 60초 셀프호스팅 빠른 시작

**일반 리눅스 서버**(Ubuntu / Debian / Fedora)나 **Synology DSM Container Manager**에서 Docker Compose와 테일넷 전용 Tailscale Serve로 바로 띄울 수 있습니다.

```bash
# 1. 저장소 클론 및 비루트 바인드 마운트 디렉터리 생성
git clone <your-repo-url> /srv/nas-copilot-desk
cd /srv/nas-copilot-desk
mkdir -p workspaces runtime desk-home

# 2. 비공개 환경 설정 파일 준비 (.env는 절대 커밋하지 마세요)
cp .env.example .env && chmod 600 .env
# .env 편집: DESK_ACP_MODE=live, DESK_PUBLIC_ORIGIN, DESK_PREVIEW_ORIGIN,
# GitHub OAuth 정보, DESK_ALLOWED_GITHUB_USER_IDS, DESK_ALLOWED_TAILSCALE_LOGINS,
# 32자 이상의 무작위 DESK_SESSION_SECRET을 입력합니다.

# 3. 호스트 UID/GID에 맞춘 강화 컨테이너 빌드 및 실행
DESK_UID="$(id -u)" DESK_GID="$(id -g)" docker compose up -d --build

# 4. 유닉스 소켓으로 헬스체크 확인
curl --unix-socket /srv/nas-copilot-desk/runtime/desk.sock http://localhost/health

# 5. Tailscale Serve로 테일넷 내부에만 게시 (Tailscale Funnel 사용 금지)
sudo tailscale serve --bg --https=443 unix:/srv/nas-copilot-desk/runtime/desk.sock
sudo tailscale serve --bg --https=8443 unix:/srv/nas-copilot-desk/runtime/desk.sock
```

### 기본 적용된 컨테이너 보안 강화

| 보안 계층 | `docker-compose.yml` 및 `Dockerfile` 기본 설정 |
| --- | --- |
| **비루트 실행** | `${DESK_UID:-1000}:${DESK_GID:-1000}` 계정으로 실행 (Synology DSM 기존 GID `100` 완벽 대응) |
| **최소 리눅스 권한** | `cap_drop: [ALL]`, `no-new-privileges:true`, 읽기 전용 루트 파일시스템(`read_only: true`) 및 용량 제한 `tmpfs` `/tmp` |
| **컨테이너 TCP 포트 0개** | `ports:`를 열지 않고 호스트 바인드 마운트 `./runtime/desk.sock`(`0600`)으로만 통신 |
| **Docker 소켓 미노출** | `/var/run/docker.sock`을 마운트하거나 제어하지 않음 |
| **루프백 전용 강제** | 서버가 `0.0.0.0` 등 비루프백 `DESK_HOST` 바인딩을 시작 단계에서 무조건 차단 |

Synology DSM 단계별 설정, 어댑터별 로그인 방법, 백업·롤백 절차, 배포 후 보안 검증 명령은 **[셀프호스팅 운영 가이드](docs/SELF_HOSTING.md)**와 **[Tailscale Serve 템플릿](deploy/tailscale-serve.template.json)**에서 확인할 수 있습니다.

---

## 사전 실행 승인 방화벽 & Git Worktree 격리

NAS Copilot Desk는 영향이 큰 작업마다 실행 전 명시적 승인 관문을 둡니다.

- **기본 `ask` 승인 모드:** 셸 명령이나 파일 수정 요청이 들어오면 데스크톱, 모바일 시트, 또는 Remote Inbox에서 직접 승인·거부할 때까지 실행을 멈춥니다. 여러 브라우저 탭이 열려 있어도 동일 승인 건은 한 번만 처리됩니다.
- **실행 전 위험도 자동 분류:** 대기 중인 요청을 **`GIT PUSH`**, **`HIGH-RISK SHELL`**(`rm -rf`, `git reset --hard`, `git clean -fd`, `curl | sh`, `sudo`, `dd`, `mkfs` 등 파괴·특권 명령), **`SHELL`**, **`FILE WRITE`**로 분류해 명령문과 작업 경로를 함께 보여줍니다.
- **기본 활성 `DESK_ALWAYS_APPROVE_GIT_PUSH=1`:** 특정 세션에 범위가 한정된 `yolo` 자율 모드를 켜더라도(UI 배지 표시, 언제든 해제 가능), `git push`(강제 푸시 포함)와 `gh pr merge`는 명시적으로 비활성화하지 않는 한 계속 차단되어 운영자 승인을 요구합니다.
- **세션별 격리 Git Worktree (`Auto` / `Isolated` / `Direct`):** `DESK_AUTO_WORKTREES=1` 설정 시 깨끗한 저장소는 `DESK_WORKTREE_ROOT` 아래에 세션 전용 브랜치와 워크트리를 자동 생성합니다. 변경 사항이 남아 있거나 Git 저장소가 아닌 폴더는 안전하게 `Direct` 모드로 동작하며, 원할 때 `Isolated`를 직접 선택할 수도 있습니다.
- **되돌릴 수 있는 숨김 Ref Git 체크포인트:** 브랜치나 `HEAD`를 건드리지 않고 추적·미추적 파일을 숨김 로컬 Git Ref에 스냅샷으로 저장합니다. 복원 시에는 실행 중인 에이전트를 중지하고 안전 체크포인트를 먼저 남긴 뒤 되돌립니다.
- **Review & Ship 고정 인자(fixed-argv) 게이트:** 커밋, 푸시, PR 생성, CI 체크 확인, 병합은 셸 문자열 보간 없이 고정 인자 배열로만 실행하며, 깨끗한 워크트리·통과한 체크·정확한 `MERGE #<번호>` 확인 입력을 모두 만족해야 병합합니다.

---

## 공식 멀티 어댑터 매트릭스

모든 어댑터는 **각 제공사의 공식 CLI·공식 SDK, 사용자가 직접 입력한 BYOK HTTPS API, 또는 루프백 SSRF 가드로 보호된 로컬 추론 서버만** 연동합니다. 비공식 과금 우회 프록시나 타 제공사 자격 증명 가로채기는 일절 포함하지 않습니다.

| 어댑터 ID | 표시 이름 | 연동 방식 | 인증 및 환경 변수 | 기능 및 보안 가드레일 |
| --- | --- | --- | --- | --- |
| `copilot` | **Copilot CLI (ACP)** | 공식 GitHub Copilot CLI (`@agentclientprotocol/sdk` 기반 `copilot --acp --stdio`) | 영속 홈에서 `copilot auth login` (또는 `copilot login`), `COPILOT_CLI_PATH` | 전체 도구 실행, 스트리밍, 플랜, 승인 방화벽, 네이티브 재개·압축 |
| `claude` | **Claude Code** | 공식 Anthropic `@anthropic-ai/claude-agent-sdk` 및 Claude Code CLI | 기본 `claude login` 또는 `ANTHROPIC_API_KEY`, `CLAUDE_CLI_PATH` | 전체 도구 실행, 스트리밍, 서브에이전트, 승인 방화벽, 네이티브 세션 재개 |
| `codex` | **Codex CLI** | 공식 OpenAI Codex CLI (`codex exec --json`) | 기본 `codex login` 또는 `OPENAI_API_KEY`, `CODEX_CLI_PATH` | 전체 도구 실행, `workspace-write`/`read-only` 샌드박스, 스레드 재개 |
| `byok-openai` | **OpenAI-Compatible (BYOK)** | 공식 OpenAI 및 호환 HTTPS API | `DESK_OPENAI_API_KEY`, `DESK_OPENAI_BASE_URL`, `DESK_OPENAI_MODELS` | 안전한 대화·리뷰 전용(호스트 명령 미실행), HTTPS 강제 + DNS 고정 SSRF 가드 |
| `byok-anthropic` | **Anthropic-Compatible (BYOK)** | 공식 Anthropic 및 호환 HTTPS API | `DESK_ANTHROPIC_API_KEY`, `DESK_ANTHROPIC_BASE_URL`, `DESK_ANTHROPIC_MODELS` | 안전한 대화·리뷰 전용(호스트 명령 미실행), HTTPS 강제 + DNS 고정 SSRF 가드 |
| `ollama` | **Ollama (Local)** | 로컬 Ollama 서버 (`/api/chat`, `/api/tags`) | `DESK_OLLAMA_ENABLED=1`, `DESK_OLLAMA_BASE_URL`, `DESK_OLLAMA_MODELS` | 안전한 대화·리뷰 전용, **DNS 리바인딩 방어 루프백 전용 SSRF 가드** |
| `mlx` | **Apple Silicon MLX (Local)** | 로컬 `mlx_lm.server` OpenAI 호환 서버 | `DESK_MLX_ENABLED=1`, `DESK_MLX_BASE_URL`, `DESK_MLX_MODELS` | 안전한 대화·리뷰 전용, **DNS 리바인딩 방어 루프백 전용 SSRF 가드** |

> **로컬·BYOK 엔드포인트 SSRF 방어:** `ollama`와 `mlx` 어댑터는 연결 전 DNS를 해석해 반환된 모든 IPv4/IPv6 주소가 루프백(`127.0.0.0/8`, `::1`)인지 검증하고, 검증된 IP를 소켓에 직접 고정하며 HTTP 리다이렉트를 차단합니다. 신뢰된 내부 LAN 호스트를 허용(`DESK_LOCAL_LLM_ALLOW_PRIVATE_HOSTS=1`)하더라도 링크-로컬, 클라우드 메타데이터(`169.254.0.0/16`, `fe80::/10`), 리다이렉트는 계속 차단됩니다. 외부 BYOK 어댑터는 HTTPS만 허용하며 사설·루프백·CGNAT·링크-로컬·메타데이터 대역을 모두 차단합니다.

---

## 보안 아키텍처

```mermaid
flowchart LR
    subgraph Ingress["프라이빗 인그레스 & 이중 인증"]
        PWA["브라우저 / 모바일 PWA"]
        TS["Tailscale Serve<br/>HTTPS + 유닉스 소켓<br/>(Funnel 비활성)"]
        AUTH["이중 인증 게이트<br/>Tailscale 로그인 +<br/>GitHub OAuth PKCE"]
    end

    subgraph ControlPlane["Desk 백엔드 (비루트, Docker 소켓 없음)"]
        FW["사전 실행 승인 방화벽<br/>(git push 상시 차단)"]
        SUP["세션 슈퍼바이저<br/>큐·재연결·생명주기"]
        PREV["Preview Hub<br/>분리 Origin :8443<br/>자격 증명 헤더 제거"]
        PUSH["메타데이터 전용<br/>Web Push (VAPID)"]
    end

    subgraph Adapters["공식 어댑터 7종"]
        CLI["공식 CLI 에이전트<br/>Copilot ACP · Claude Code · Codex"]
        BYOK["BYOK HTTPS 어댑터<br/>OpenAI · Anthropic<br/>(HTTPS SSRF 가드)"]
        LOCAL["로컬 LLM 어댑터<br/>Ollama · Apple MLX<br/>(루프백 SSRF 가드)"]
    end

    subgraph Workspace["격리 워크스페이스 & 전달 게이트"]
        WT["격리 Git Worktree<br/>Auto / Isolated / Direct<br/>+ 숨김 Ref 체크포인트"]
        DB["SQLite / WAL 저장소<br/>이벤트·큐·프로젝트 메모리"]
        SHIP["Review &amp; Ship 게이트<br/>고정 인자 PR &amp; 병합"]
    end

    PWA -->|"테일넷 HTTPS / WSS"| TS
    TS -->|"0600 유닉스 소켓"| AUTH
    AUTH -->|"__Host- 쿠키 + CSRF + Origin"| FW
    AUTH -->|"호스트 :8443"| PREV
    FW --> SUP
    SUP --> CLI
    SUP --> BYOK
    SUP --> LOCAL
    CLI --> WT
    SUP --> DB
    SUP --> SHIP
    SUP --> PUSH
    WT --> PREV
```

---

## 로컬 개발 및 검증

**Node.js 24+** 및 **npm 10+** 환경이 필요합니다.

### 1. 의존성 설치

```bash
npm ci
```

### 2. 결정적 Mock 모드로 로컬 실행 (외부 API 키 불필요)

로컬 테스트용 디렉터리(예: `/workspaces/demo-app`)를 지정한 뒤 백엔드와 Vite 웹 앱을 각각 실행합니다.

```bash
# 터미널 1 — 로컬 개발 전용 Mock 백엔드 (Tailscale Serve와 함께 사용 금지)
DESK_PROJECT_ROOTS=/workspaces/demo-app \
DESK_ACP_MODE=mock \
DESK_AUTH_MODE=local-dev \
DESK_LOCAL_DEV_AUTH_BYPASS=1 \
DESK_HOST=127.0.0.1 \
DESK_PORT=3000 \
npm run dev:server
```

```bash
# 터미널 2 — React/Vite PWA 개발 서버 (/api 및 /ws를 127.0.0.1:3000으로 프록시)
npm run dev:web
```

브라우저에서 `http://127.0.0.1:5173`을 엽니다.

실제 설치된 공식 CLI와 연동해 테스트하려면 `DESK_ACP_MODE=live`로 전환하고 해당 CLI에 로그인(`copilot auth login`, `claude login`, `codex login`)하면 됩니다. 독립 ACP stdio 핸드셰이크 스모크 테스트는 다음 명령으로 실행합니다.

```bash
ACP_SMOKE_TIMEOUT_MS=60000 npm run smoke:acp
```

### 3. 전체 검증 실행

```bash
npm run lint              # 무의존성 OSS 위생 및 시크릿 스캔
npm run typecheck         # TypeScript 프로젝트 레퍼런스 타입 검사
npm test                  # 단위 테스트 (packages + web)
npm run test:integration  # 서버 HTTP·WebSocket·인증·방화벽·어댑터 통합 테스트
npm run build             # 프로덕션 서버 및 PWA 번들 빌드
```

---

## 문서, 보안, 기여 및 라이선스

- **[셀프호스팅 운영 가이드](docs/SELF_HOSTING.md)** — 리눅스·Synology DSM·Docker Compose·Tailscale Serve 배포, 백업·업그레이드·롤백
- **[아키텍처 문서](docs/ARCHITECTURE.md)** — 컴포넌트 경계, 7종 공식 어댑터, SSRF 가드, 보안 모델
- **[GitHub + Tailscale 인증](docs/AUTH_TAILSCALE_GITHUB.md)** — OAuth PKCE 설정, 유닉스 소켓 Serve 구성, 세션 보안
- **[제품 개요](docs/PRODUCT_BRIEF.md)** — 핵심 워크플로, 데스크톱·모바일 UX 원칙 및 범위
- **[마일스톤](docs/MILESTONES.md)** — M0부터 V10 오픈소스 하드닝까지의 개발 이력
- **[내부 이벤트 모델](docs/EVENT_MODEL.md)** — 시퀀스 기반 이벤트 스키마, 승인 상태, 마스킹 규칙
- **[ACP 리서치 및 스모크 노트](docs/ACP_RESEARCH.md)** — 공식 `@agentclientprotocol/sdk` stdio 프로토콜 검증 기록
- **[디자인 콘셉트](docs/DESIGN_CONCEPTS.md)** — 데스크톱 워크벤치, 모바일 승인 시트, 디자인 시스템 원칙
- **[원격 운영자 UX 리서치](docs/REMOTE_INBOX_RESEARCH.md)** — Remote Inbox, 대기열·스티어링 설계 배경
- **[보안 정책](SECURITY.md)** — 취약점 비공개 제보 절차, 위협 모델, 심층 방어 불변식
- **[기여 가이드](CONTRIBUTING.md)** — 개발 환경, 검증 기준, 공식 어댑터 전용 정책
- **[라이선스](LICENSE)** — [MIT License](LICENSE) 적용
