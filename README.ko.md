# dsh-27b-verify-hook

[English](README.md) | **한국어**

OpenAI 호환 로컬 **27B–32B** 코딩 모델 환경에서 [DeepSeek Harness (`dsh`)](https://www.npmjs.com/package/@deepseek-ai/dsh)를 안정적으로 돌리기 위한 경량·무의존성 Cordis 플러그인 및 프리셋 모음입니다.

## 주요 기능 (실측 기반 제로 노이즈 안전망)

정상 흐름에는 일절 개입하지 않고, 로컬 27B–32B 모델에서 반복적으로 확인된 실패 패턴이 발생했을 때만 짧은 보정 메시지를 주입합니다.

1. **편집 직후 초경량 문법 검사 (`tools/post-execute`)**
   - `.json`, `.py`(`py_compile` + `ruff`), `.js`/`.mjs`/`.cjs`(`node --check`), `.sh`/`.bash`(`bash -n`), `.yml`/`.yaml`, **`.html`/`.htm` 인라인 `<script>` 블록** 구문 오류 즉시 탐지.
   - 27B 모델이 `write` 대신 `bash`의 `cat > path` / `tee path`로 파일을 작성하는 경우도 대상 경로를 추출해 동일하게 문법 검사 수행.
   - 프로젝트 루트(`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`)당 1회 검증 명령 힌트(`[auto-verify hint]`) 제공.
2. **무수정 유사 `bash` 헛바퀴 감지 (`tools/post-execute`)**
   - `dsh` 기본 `repeat-tool-reminder`는 인자가 완전히 같을 때만 동작합니다. 파일 수정 없이 플래그만 살짝 바꿔가며(`--virtual-time-budget=20000` → `30000` 등) 같은 계열의 셸 점검을 5회 이상 연속 실행할 때 `[loop-hint]`를 1회 주입해 루프를 끊습니다.
3. **종료 경계 안전망 복구 (`agent/turn-stopping`)**
   - **Gate 1 (`max-tokens` 복구, 턴당 최대 3회):** 도구 호출 없이 `<think>`만으로 `max_tokens`를 소진한 *사고 폭발*과 일반 *대형 파일 잘림*을 구분해, 250줄 이하 모듈 분할 작성을 유도.
   - **Gate 2 (`thinking-only` / 빈 응답 복구, 턴당 최대 2회):** 사고만 하고 도구나 텍스트 없이 턴이 끝나는 현상 복구.
   - **Gate 3 (반복 가드 복구 + 연속 에스컬레이션):** 로컬 게이트웨이 반복 차단(`the model kept repeating itself` 등) 감지 시 1회차 일반 재작성 → 2회 연속 시 우회 전략(CLI/짧은 모듈) 전환 유도 → 3회 연속 시 오염된 히스토리 반복 어트랙터에서 토큰을 태우지 않도록 깔끔히 종료.

## 의도적으로 제외한 항목 (벤치마크 회귀 확인)

로컬 27B(`Inkling-2-Mini Q4_K_XL`, 128K) 7종 코딩 벤치마크(`T5`–`T7`, 25개 숨김 테스트) 및 장시간 Free 모드 실측 결과:

- **`verify-on-stop` 강제 게이트 제외:** 27B에서 중복 실행과 thinking 타임아웃을 유발해 통과율이 **22/25 (88%) → 13/25 (52%)**로 하락.
- **`reasoningEffort: high` 기본값 제외:** 자유 형식 대형 작업에서 65K 토큰을 `<think>`만으로 소진(디스크 기록 0B).
- **`hashline` MCP 제외:** 27B에서는 네이티브 `tool-fs` + `tool-fs-search`가 속도와 정확도 모두 우세.

## `dsh` 설치 방법

```bash
git clone https://github.com/reezex0-ux/dsh-27b-verify-hook.git ~/.dsh/plugins/dsh-27b-verify-hook
mkdir -p ~/.dsh/profiles/headless/node_modules/@local
ln -sfn ../../../../plugins/dsh-27b-verify-hook ~/.dsh/profiles/headless/node_modules/@local/dsh-27b-verify-hook
```

프로필 패치 YAML에 아래 항목을 추가하세요(전체 예시는 [`presets/minimal-27b-headless.yml`](presets/minimal-27b-headless.yml), [`presets/minimal-27b-web.yml`](presets/minimal-27b-web.yml) 참고):

```yaml
- insert:
    - id: verify-hook-27b
      name: '@local/dsh-27b-verify-hook'
```

## 테스트 실행

외부 npm 의존성 없이 Node.js 20+ 내장 테스트 러너로 검증합니다:

```bash
npm test
```

## 라이선스

MIT ([`LICENSE`](LICENSE))
