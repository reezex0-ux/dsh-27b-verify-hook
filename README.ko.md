# dsh-27b-verify-hook (v3.0 ??Meta-Harness ?먮뵒??

[English README](./README.md)

濡쒖뺄 27B??5B 紐⑤뜽(Muse-Glimmer-1.5-30B 256K, Qwen 27B??5B ????[DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness)瑜??꾪븳 **Meta-Harness (`arXiv:2603.28052`) ?몃? 猷⑦봽 ?섎꽕??理쒖쟻???붿쭊, 臾댁냼??Zero-Noise) Cordis ?뚮윭洹몄씤, Train/Held-out 踰ㅼ튂留덊겕 ?ㅼ쐞??諛??먮낯 ?몃젅?댁뒪 遺꾩꽍湲?*?낅땲??

---

## 二쇱슂 援ъ꽦 (v3.0.0)

### 1. 臾댁냼??Cordis ?고????뚮윭洹몄씤 (`index.js`)
?뺤긽?곸씤 ?먯깋/?몄쭛/?ㅽ뻾 ?댁뿉???띿뒪?몃? ?쇱젅 二쇱엯?섏? ?딆븘 KV 罹먯떆 ?⑥쑉???좎??섍퀬, ?ㅼ젣 ?ㅻ쪟쨌?뺤껜쨌?덈떒 ?곹솴?먯꽌留??뺣? 媛쒖엯?⑸땲??
- **1??`[env-bootstrap]`**: 源딆씠 2 ?뚰겕?ㅽ럹?댁뒪 援ъ“ 諛??꾧뎄 媛?⑹꽦 ?붿빟(1??1?ㅽ뀦?먮쭔 1??二쇱엯).
- **?먮룞 臾몃쾿 寃利?`[auto-check]`**: ?뚯씪 ?섏젙 吏곹썑 `py_compile`, `ruff`, `node --check`, `bash -n`, JSON/YAML, HTML ?몃씪??`<script>` 利됱떆 寃利?
- **?ㅻ쭏??`[edit-heal]`**: `edit` ?ㅽ뙣 ???붿껌??`new_string`???대? ?뚯씪??議댁옱?섎뒗吏 ?먮룞 ?먯?(Meta-Harness ?몃? 猷⑦봽媛 ?먮낯 ?몃젅?댁뒪?먯꽌 ?먮룞 諛쒓껄!)?섍굅??媛??媛源뚯슫 `old_string` ?듭빱 二쇰? 諛쒖톸 諛섑솚.
- **猷⑦봽쨌?뺤껜쨌以묐떒 蹂듦뎄**: `[loop-hint]`, `[missing-artifact]`/`[missing-dep]`, `[failure-adapt]`, `[post-error-stall]`, `[hang-timeout]`, 3醫?醫낅즺 蹂듦뎄 寃뚯씠??`repetition`, `max_tokens`, `thinking-only`).
- **?듯듃?????붾젅硫뷀듃由?*: 踰ㅼ튂留덊겕 ?ㅽ뻾 ??`DSH_HOOK_TRACE=1` ?섍꼍 蹂?섎줈 紐⑤뱺 ??諛쒕룞 ?댁뿭??`stderr` JSONL濡?湲곕줉(?꾨줈?뺤뀡 湲곕낯媛믪? ?꾩쟾 臾댁쓬).

### 2. Meta-Harness ?몃? 猷⑦봽 理쒖쟻???붿쭊 (`meta-harness/`)
[**Meta-Harness: End-to-End Optimization of Model Harnesses** (`arXiv:2603.28052`)](https://arxiv.org/abs/2603.28052)???듭떖 ?먯튃??洹몃?濡?援ы쁽?덉뒿?덈떎:
- **鍮꾩븬異??뚯씪?쒖뒪??Experience Store (`meta-harness/store/runs/<run-id>/`)**: ?꾨낫蹂??꾩껜 ?뚯뒪(`index.js`, `preset.yml`, `patch.diff`), `hypothesis.md`, `scores.json`, ?먮낯 ?ㅽ뻾 ?몃젅?댁뒪(`traces/*.ndjson`, `.stderr`, `.verify.json`)瑜??먯떎 ?놁씠 蹂댁〈.
- **寃쏀뿕 議고쉶 CLI (`meta-harness/mh.mjs`)**: `init`, `eval`, `frontier`(?뺥솗????쨌 ?쒓컙 ??쨌 ?좏겙 ??쨌 ?ㅽ뀦 ???ㅻぉ??Pareto ?꾨줎?곗뼱), `list`, `diff`, `failures`, `trace`, `audit`, `evolve`, `promote`.
- **臾쇰━ 寃⑸━ Proposer ?뚮뱶諛뺤뒪 + `PROPOSER_SKILL.md`**: 肄붾뵫 ?먯씠?꾪듃 Proposer(`codex`, `claude`, `dsh`)瑜?`harness/`, `test/`, `tools/mh.mjs`, `store/`(Train ?꾩슜)留??닿릿 ?꾩떆 ?뚮뱶諛뺤뒪?먯꽌 ?ㅽ뻾??`bench/`? `heldout/` ?좎텧??臾쇰━?곸쑝濡?李⑤떒.
- **?덊떚-?ㅻ쾭?쇳똿 媛먯궗湲?(`meta-harness/lib/audit.mjs`)**: 臾몃쾿쨌Cordis 怨꾩빟쨌?쒗겕由온룸깽移섎쭏??怨쇱젣/?앸퀎???섎뱶肄붾뵫???먮룞 ?먯? 諛?李⑤떒.

### 3. Train / Held-out 遺꾨━ 踰ㅼ튂留덊겕 (`bench/`)
- **Train (`bench/tasks-train.mjs`, 6怨쇱젣 / 30 assertions)**: `H1`(9?뚯씪 由ы뙥?좊쭅), `H2`(asyncio ?숈떆???덉씠??, `H3`(誘몃땲 SQL ?붿쭊), `H4`(?먯긽 NDJSON ?뚯씠?꾨씪??, `H7`(Node ESM ?대깽???쇱슦??, `H8`(SQLite ?몃옖??뀡 留덉씠洹몃젅?댁뀡).
- **Held-out (`bench/tasks-heldout.mjs`, 4怨쇱젣 / 20 assertions)**: `H5`(?꾨젅???꾨줈?좎퐳 ?곹깭癒몄떊), `H6`(DAG ?ㅼ?以꾨윭), `H9`(Node ESM AsyncLRUCache/single-flight), `H10`(Decimal CSV 議곗젙 CLI).

---

## ?쇱씠釉??뚯씪???ㅼ륫 (M8 Muse-Glimmer-1.5-30B 쨌 Citri Vulkan 쨌 256K)

`v2.4.0` ?먮낯 ?몃젅?댁뒪瑜???곸쑝濡?`mh evolve --iterations 2 --proposer codex`瑜??ㅽ뻾??寃곌낵, `codex` Proposer媛 `H3` ?몃젅?댁뒪??4?ㅽ뀦 ??퉬 猷⑦봽(`old_string` 遺??+ `new_string` 湲곗〈????`buildEditFailureHint`媛 `null` 諛섑솚)瑜??ㅼ뒪濡?吏꾨떒쨌?섏젙??1?뚯쟾 留뚯뿉 Pareto ?꾧꺽 ?곗쐞 ?꾨낫(`run-001-iter1-codex`)瑜??앹꽦?덇퀬, 誘멸났媛?Held-out 20/20 寃뚯씠?몃룄 臾댄쉶洹 ?듦낵?덉뒿?덈떎:

| 遺꾪븷 | ?꾨낫 | ?듦낵 | ?뚯슂 ?쒓컙 | ?ㅽ뀦 | ?꾧뎄 ?몄텧 | 珥??좏겙 |
|---|---|---:|---:|---:|---:|---:|
| **Train** (`H1..H4,H7..H8`) | `run-000-v24-baseline` | 30/30 (100%) | 292.2s | 48 | 71 | 335,544 |
| **Train** (`H1..H4,H7..H8`) | `run-001-iter1-codex` | **30/30 (100%)** | **249.9s (-14.5%)** | **39 (-18.8%)** | **57 (-19.7%)** | **254,282 (-24.2%)** |
| **Held-out** (`H5..H6,H9..H10`) | `run-000-v24-baseline` | 20/20 (100%) | 176.5s | 29 | 33 | ??|
| **Held-out** (`H5..H6,H9..H10`) | `run-001-iter1-codex` | **20/20 (100%)** | 188.3s | 31 | 35 | ??|
| **?꾩껜 (10怨쇱젣)** | `v2.4.0` -> `v3.0.0` | **50/50 -> 50/50** | **468.7s -> 438.2s (-6.5%)** | **77 -> 70 (-9.1%)** | **104 -> 92 (-11.5%)** | ??|

---

## 鍮좊Ⅸ ?쒖옉

```bash
npm test
npm run mh:audit
node meta-harness/mh.mjs init
node meta-harness/mh.mjs eval --split train --label baseline
node meta-harness/mh.mjs evolve --iterations 2 --proposer codex
node meta-harness/mh.mjs promote <best-run-id> --baseline <baseline-run-id> --apply
```
