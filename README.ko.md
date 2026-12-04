# Gemini Web MCP

MCP 클라이언트(`agy`, Claude Code, Codex 등)에서 브라우저에 로그인된 Gemini 웹(`https://gemini.google.com`)에 직접 질문을 보내고 Markdown 답변을 받아오는 로컬 브리지 프로젝트입니다.

## 구성 요소

워크스페이스는 3개의 패키지로 구성됩니다.

1. `packages/protocol`: Hub와 브라우저 확장 간 공용 메시지 타입, 에러 코드, DOM 셀렉터 정의
2. `packages/backend`: 로컬 싱글톤 Hub 데몬(`127.0.0.1:43123`), CLI, MCP 서버(`stdio` 및 Streamable HTTP `/mcp`)
3. `packages/extension`: Aside Browser / Brave / Chrome / Edge / Arc용 Chromium Manifest V3 확장 프로그램

동작 흐름:

1. MCP 클라이언트가 `packages/backend/dist/mcp-stdio.js`를 stdio MCP 서버로 실행합니다.
2. MCP 어댑터는 로컬 Hub 데몬(`127.0.0.1:43123`)에 연결하며, 실행 중이 아니면 백그라운드로 자동 시작합니다.
3. 브라우저 확장은 `ws://127.0.0.1:43123/ws`로 인증된 WebSocket 연결을 유지합니다.
4. Hub는 변경 명령(`ask`, `new_chat`, `stop`)을 FIFO 큐로 직렬화하여 확장의 Gemini 탭으로 전달합니다.
5. Content script가 Gemini 답변 DOM을 Markdown(코드 블록 언어, 수식, 표, 중첩 목록 포함)으로 변환해 반환합니다.

## 보안 설계

- Hub는 `127.0.0.1` 루프백 인터페이스에만 바인딩됩니다.
- WebSocket 업그레이드는 `chrome-extension://` 또는 `moz-extension://` Origin과 로컬 인증 토큰을 검증합니다.
- 인증 토큰은 `~/.config/gemini-web-mcp/token`에 `0600` 권한으로 저장되며 git에 포함되지 않습니다.
- 로그인 페이지(`AUTH_REQUIRED`)나 CAPTCHA/보안 확인(`CHALLENGE_DETECTED`)이 감지되면 우회를 시도하지 않고 구조화된 오류를 반환합니다.
- 제출 후 새 턴이 시작되지 않으면 `SUBMIT_FAILED`를, Gemini 웹이 내부 오류 응답을 출력하면 `GEMINI_ERROR`를 반환합니다.

## 빌드 및 초기 설정

```bash
cd <repo-root>
pnpm install
pnpm build
pnpm setup
```

`pnpm setup`은 `~/.config/gemini-web-mcp/token` 파일을 생성하고, 확장에서 바로 읽을 수 있도록 `packages/extension/dist/local-config.json`을 생성합니다.

## Aside / Brave / Chrome 확장 설치 방법

1. Brave에서 `brave://extensions` (Chrome은 `chrome://extensions`) 주소로 이동합니다.
2. 오른쪽 상단의 **개발자 모드(Developer mode)** 를 켭니다.
3. **압축해제된 확장 프로그램을 로드합니다(Load unpacked)** 버튼을 클릭합니다.
4. 저장소 안의 `packages/extension/dist` 폴더를 선택합니다.
5. 브라우저에서 `https://gemini.google.com`을 열어 Google 계정이 로그인되어 있는지 확인합니다.
6. 확장 팝업 아이콘을 눌러 상태 배지가 **Connected**로 표시되는지 확인합니다.
   - 만약 토큰이 수동 입력 상태로 보이면 `~/.config/gemini-web-mcp/token` 값을 복사해 팝업의 `Auth Token` 칸에 붙여넣고 `Save & Reconnect`를 누르세요.

## MCP 등록 (agy 예시)

```bash
agy mcp add gemini-web node "$(pwd)/packages/backend/dist/mcp-stdio.js"
agy mcp list
```

## 제공되는 MCP 도구

- `gemini_ask`: Gemini 웹에 질문을 입력하고 완료된 Markdown 답변을 반환 (`model`, `thinkingLevel`, `newChat`, `chatUrl`, `tabId`, `timeoutSeconds`, `includeThoughts`, `openNewTab`, `focusTab` 지원)
- `gemini_new_chat`: 새 Gemini 채팅 시작 (`model`, `thinkingLevel` 지정 가능)
- `gemini_list_models`: 현재 Gemini 웹 탭에서 선택 가능한 모델과 사고 수준 컨트롤 목록 조회
- `gemini_select_model`: Gemini 웹의 모델과 사고 수준 변경 (`model`, `thinkingLevel`)
- `gemini_read_chat`: 현재 열려 있는 Gemini 대화 내역을 Markdown으로 읽기 (`lastN`, `includeThoughts` 지원)
- `gemini_stop`: 생성 중인 응답 중지 및 진행 중인 브리지 명령 취소
- `gemini_status`: Hub 데몬 상태, 연결된 확장 정보, 열린 Gemini 탭 목록, 최근 로그 조회 (`logLimit` 지원, 기본값 10)
- `gemini_inspect_dom`: Gemini 페이지 DOM 셀렉터 매칭 여부, 현재 모델, 툴바 버튼 및 인증/챌린지 상태 진단

## 모델 및 사고 수준 지정

`gemini_ask`, `gemini_new_chat`, `gemini_select_model` 호출 시 `model`과 `thinkingLevel`을 전달할 수 있습니다.

- `model`: `auto`, `fast`, `thinking`, `pro`, `deep-think`, `Hydrogen`, `Neon`, `Carbon` 또는 Gemini 웹 메뉴에 표시된 이름(`자동 모드`, `일상생활 지원`, `심층 분석`, `코드 및 복잡한 작업`, `빠른 모드`, `사고 모드`, `Pro`, `gemini-2.5-pro` 등)
- `thinkingLevel`: `low`, `medium`, `high` (`off`/`minimal`은 `low`로, `xhigh`/`max`는 `high`로 가장 가까운 수준에 매핑; 구형 UI에서는 `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `auto` 지원)
- 허브 데몬 환경 변수로 기본값 지정 가능: `GEMINI_WEB_DEFAULT_MODEL`, `GEMINI_WEB_DEFAULT_THINKING_LEVEL`
- Gemini 웹 모드 메뉴 내부에 확장 가능한 `사고 수준`(`낮음`/`보통`/`높음`) 섹션이 있을 때, 현재 `자동 모드` 상태이면서 `thinkingLevel`만 지정하면 호환되는 모드로 전환한 뒤 해당 사고 수준을 적용합니다.
- 별도의 사고 수준 컨트롤이 없고 통합 모드 메뉴만 제공되는 경우, `model`을 생략하면 `thinkingLevel`에 맞는 통합 모드로 자동 매핑됩니다.

## CLI 사용 예시

```bash
node packages/backend/dist/cli.js status
node packages/backend/dist/cli.js models
node packages/backend/dist/cli.js select-model --model pro --thinking-level high
node packages/backend/dist/cli.js new-chat --model fast --thinking-level low --new-tab --focus
node packages/backend/dist/cli.js ask "안녕하세요, 간단히 자기소개 해주세요." --new --model pro --thinking-level high --thoughts --focus
node packages/backend/dist/cli.js read --last 4 --thoughts
node packages/backend/dist/cli.js stop --tab 123
node packages/backend/dist/cli.js inspect --url "https://gemini.google.com/app/example"
node packages/backend/dist/cli.js daemon stop
```

## 테스트

```bash
pnpm typecheck
pnpm test
```

---

<a href="https://www.buymeacoffee.com/lungo" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="50"></a>
