# dsh-27b-verify-hook

[English](README.md) | **한국어**

OpenAI 호환 로컬 **27B–32B** 코딩 모델 환경에서 [DeepSeek Harness (`dsh`)](https://www.npmjs.com/package/@deepseek-ai/dsh)를 안정적으로 돌리기 위한 경량·무의존성 Cordis 플러그인 및 프리셋 모음입니다.

## 주요 기능 (실측 기반 제로 노이즈 안전망)

정상 흐름에는 일절 개입하지 않고, 로컬 27B–32B 모델에서 반복적으로 확인된 실패 패턴이 발생했을 때만 짧은 보정 메시지를 주입합니다.

1. **편집 직후 초경량 문법 검사 (`tools/post-execute`)**
   - `.json`, `.py`(`py_compile` + `ruff`), `.js`/`.mjs`/`.cjs`(`node --check`), `.sh`/`.bash`(`bash -n`), `.yml`/`.yaml`, **`.html`/`.htm` 인라인 `<script>` 블록** 구문 오류 즉시 탐지.
   - 27B 모델이 `write` 대신 `bash`의 `cat > path` / `tee path`로 파일을 작성하는 경우도 대상 경로를 추출해 동일하게 문법 검사 수행.
2. **`edit` 실패 시 자가 치유 발췌 (`tools/post-execute`)**
   - 성공 시 무소음. `edit`이 공백·들여쓰기 불일치로 실패했을 때만 가장 가까운 줄 주변(번호 포함)을 짧게 첨부(`[edit-heal]`)해 1턴 만에 교정하도록 유도.
3. **무수정 유사 `bash` 헛바퀴 감지 (`tools/post-execute`)**
   - `dsh` 기본 `repeat-tool-reminder`는 인자가 완전히 같을 때만 동작합니다. 파일 수정 없이 플래그만 살짝 바꿔가며(`--virtual-time-budget=20000` → `30000` 등) 같은 계열의 실행·점검 명령을 5회 이상 연속 실행할 때 `[loop-hint]`를 1회 주입해 루프를 끊습니다(`grep`/`ls`/`cat`/`sed` 등 단순 읽기 탐색 명령은 제외).
4. **종료 경계 안전망 복구 (`agent/turn-stopping`)**
   - **Gate 1 (`max-tokens` 복구, 턴당 최대 3회):** 도구 호출 없이 `<think>`만으로 `max_tokens`를 소진한 *사고 폭발*과 일반 *대형 파일 잘림*을 구분해, 250줄 이하 모듈 분할 작성을 유도.
   - **Gate 2 (`thinking-only` / 빈 응답 복구, 턴당 최대 2회):** 사고만 하고 도구나 텍스트 없이 턴이 끝나는 현상 복구.
   - **Gate 3 (게이트웨이 무의존 반복 감지 + 연속 에스컬레이션):** 게이트웨이 차단 문구(`the model kept repeating itself`)뿐 아니라 어시스턴트 스트림 내 반복 줄·인라인 토큰 루프를 자체 감지. 1회차 일반 재작성 → 2회 연속 시 우회 전략 전환 → 3회 연속 시 오염 히스토리에서 토큰을 태우지 않도록 깔끔히 종료.

## A/B 및 덜어내기(Ablation) 실측 결과

로컬 27B(`Inkling-2-Mini Q4_K_XL`, 128K)에서 내장 4종 벤치마크(`bench/run-ab.mjs`, 17개 숨김 검증)를 비교한 결과:

| 구성 | 통과율 | 총 소요 시간 | 스텝 | 비고 |
|---|---:|---:|---:|---|
| `A_no_hook` (플러그인 제거) | 17/17 | 77.6초 | 22 | 안전망 없음 |
| `B_v2_base` (`v2.0` + `[auto-verify hint]`) | 17/17 | 72.1초 | 23 | 프로젝트 검증 힌트가 스텝 +1 / 5.7초 증가 |
| **`C_v21_lean` (`v2.1` 경량화 + `edit-heal`)** | **17/17** | **66.4초** | **22** | **최단 시간(무플러그인 대비 -14%, v2.0 대비 -8%), 불필요 코드 ~80줄 삭제** |

## 의도적으로 제외·삭제한 항목 (실측 회귀 및 Ablation 확인)

- **`[auto-verify hint]` 삭제 (`v2.1.0`):** 27B가 이미 스스로 `unittest`/`pytest`/`node`를 실행했고, 약 70줄의 힌트 주입 코드를 제거하자 동일 `17/17`에서 속도가 `72.1초 → 66.4초`로 개선됨.
- **`verify-on-stop` 강제 게이트 제외:** 27B에서 중복 실행과 thinking 타임아웃을 유발해 통과율이 **22/25 (88%) → 13/25 (52%)**로 하락.
- **`reasoningEffort: high` 기본값 제외:** 자유 형식 대형 작업에서 65K 토큰을 `<think>`만으로 소진(디스크 기록 0B).
- **`hashline` MCP 제외:** 27B에서는 네이티브 `tool-fs` + `tool-fs-search`가 속도와 정확도 모두 우세.

## 유지보수 루틴 및 도구

모델이나 `dsh`를 바꿀 때 [`MAINTENANCE.md`](MAINTENANCE.md)의 4단계 루틴(*로그 분석 → 타깃 검색 → A/B & 덜어내기 측정 → 정리·배포*)을 그대로 반복하면 됩니다:

- `node scripts/analyze-logs.mjs <로그-또는-세션폴더>` — 스텝 수, 도구 오류율, KV 캐시 적중률, 반복/토큰 초과, 연속 셸 점검 현황 집계
- `node bench/run-ab.mjs --patch <패치.yml> --label <이름>` — 4종 A/B·덜어내기 미니 벤치마크 실행(구성당 1~2분)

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
