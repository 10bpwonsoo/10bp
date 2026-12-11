# 데이터 저장 · 배포 구조 (2026-12-08 개편)

## 1. 왜 바꿨나 — 예전 구조의 문제

예전 배포본은 `tools/daily_snapshot/build_bundle.py` 가 HTML 한 파일에 모든 것을 넣었다.

| 2026-12-08 V141 배포본 16,264,062 B | 크기 | 비중 |
|---|---:|---:|
| 날짜별 저장본 40개(gzip+base64, `ARCHIVE`) | 13,691,225 B | 84.2% |
| 최신 화면 데이터(`DATA`) — 최신 저장본과 내용이 같은 중복 | 1,465,487 B | 9.0% |
| 화면 코드 JS | 725,560 B | 4.5% |
| 화면 코드 CSS | 182,283 B | 1.1% |
| 틀 · 로딩 코드 | 약 199 KB | 1.2% |

- 저장일이 하루 늘 때마다 HTML 이 약 0.33 MB 커졌다. 2026-12-08 에 16.83 MB 가 되어 아티팩트 한 파일 한도(16 MiB)를 넘었다.
- 그래서 `bundle_max_dates: 40` 으로 줄였고, 10/12 · 10/13 은 화면에서 볼 수 없었다. 저장소에는 남아 있었다.
- 첫 화면에도 16.26 MB 를 모두 받았다. 과거 날짜를 하나도 열지 않아도 마찬가지였다.
- 최신 데이터가 두 번 들어 있었다. `DATA` 와 최신 날짜 저장본이 같은 내용이다.

## 2. 새 구조

### 영구 원본 — GitHub (바뀌지 않음, 기존 그대로)

| 경로 | 내용 |
|---|---|
| `marketpulse/data/archive/YYYY/MM/YYYY-MM-DD.json` | 날짜별 확정 저장본(raw). 불변 |
| `marketpulse/data/archive/superseded/<날짜>.<교체시각>.json` | `archive correct` 로 정정되기 전의 원본 |
| `marketpulse/data/archive/index.json` · `partial/` · `screenshots/` | 저장일 목록 · PARTIAL 저장 · 화면 사진 |
| `marketpulse/data/history/*.json` · `policy_events/` · `memory_history/` | 파생 시계열(append-only, 잠긴 행은 다시 쓰지 않음) |
| `marketpulse/data/site/registry.json` | **새로 추가.** 날짜 · 버전별로 배포 파일이 어느 자산 id 에 올라갔는지, 그 sha256 을 적는다. 한 번 쓴 줄은 고치지 않는다 |

### 배포본 — 아티팩트 https://claude.ai/artifact/3ERLmXjNkcrbGmfdjwbHzS

| 경로 | 내용 | 언제 바뀌나 |
|---|---|---|
| `index.html` (11 KB) | 틀과 데이터 로딩 코드만 있다. 데이터는 없다 | 화면 코드가 바뀔 때 |
| `assets/app.js` · `assets/app.css` | 화면 코드(Vite 빌드) | 화면 코드가 바뀔 때 |
| `data/latest.json` | 최신 **확정** 저장본을 가리킨다: 날짜 · data_version · 주소 · sha256 · build_id | 매일 |
| `data/manifest.json` | 연도별 색인 목록 · history 파일 목록 · 코드 sha256 · build_id | 매일 |
| `data/index/YYYY.json` | 그해 저장일 목록: 상태 · 버전 · 주소 · sha256 · 정정 이력 · 이전 버전 | 매일 |
| `data/history/<이름>/YYYY.json` | 파생 시계열을 연도별로 나눈 것. 이름은 regime_history · ai_sentiment · ai_regime · rates_regime · oil_regime · memory_cycle · semiconductor_cycle · event_history · memory_price | 매일 |
| `/_blob/<id>` (자산 저장소) | 날짜별 저장본 `mp-snapshot/1` 형식 `{date, data_version, text_sha256, z: gzip+base64}`. 내용은 `storage_view(저장본)` 으로, 예전 배포본과 글자 하나 다르지 않다 | 날짜마다 한 번 올리고 바꾸지 않는다 |

빌드 결과는 `build/site/` 에 생긴다(gitignore). `build/site/data/snapshots/YYYY/MM/DD.json` 은 자산으로 올릴 파일이고, 게시 `files` 에는 넣지 않는다.

### 날짜별 저장본을 자산 저장소에 두는 이유

게시할 때마다 함께 올리는 파일은 버전당 511개 · 256 MB 가 한도다. 하루 1개씩 쌓으면 2년 안에 파일 수가 넘친다.

자산 저장소는 아티팩트당 1 GiB · 5,000개이고, 버전과 상관없이 남는다. 한 번 올리면 바뀌지 않는 성질도 '확정본은 고치지 않는다' 와 맞는다.

시험에서 `.gz` 그대로는 415(Unsupported Media Type)로 거절됐다. 그래서 gzip 을 base64 로 바꿔 JSON 안에 담는다.

## 3. 화면이 데이터를 읽는 방식 (`tools/site/site_template.html`)

1. 처음 열면 `data/latest.json`(0.3 KB)과 그것이 가리키는 저장본 하나(약 0.38 MB)만 받는다. 날짜 목록이 필요해 `data/manifest.json` 과 `data/index/YYYY.json` 도 받는다.
2. 과거 날짜를 고르면 그 날짜 파일 하나만 받는다. 한 번 받은 것은 메모리에 남겨 다시 받지 않는다.
3. 받은 내용은 gzip 을 풀고 sha256 이 색인과 같은지 확인한 뒤, 글자 그대로 화면에 넘긴다.
4. 실패하면 받은 것으로 기억하지 않는다. '다시 시도' 나 5초 폴링이 새로 받는다.
   - 상단 줄에는 '데이터를 불러오지 못했습니다 — 이유' 와 [다시 시도] 버튼이 나온다.
   - 날짜 탐색 창에는 '<날짜> 저장본을 불러오지 못했습니다' 와 [다시 시도] 가 나온다.
   - 실패한 날짜의 화면을 다른 날짜 데이터로 채우지 않는다. LIVE 화면은 그대로 둔다.
5. `latest` · `manifest` · 색인은 `cache: no-cache` 로 받아 매번 서버에 새 판이 있는지 확인한다. 자산은 바뀌지 않으므로 브라우저 기본 캐시를 쓴다.
6. LIVE 화면은 최신 확정 저장본 하나로만 그린다. 예전 `DATA` 와 내용이 같다는 것을 13개 섹션 모두 확인했다.

## 4. 하루 순서와 멱등성 (`tools/site/build_site.py`)

```
저장본 확정(build_day full · validate · history)        ← 기존 그대로
→ build_site.py prepare      날짜별 배포 파일 생성. 등록부와 대조하고 올릴 목록을 낸다
→ Artifact 자산 업로드        그날 파일 하나
→ build_site.py register D <id> <sha256>   업로드 결과의 sha256 이 파일과 같아야 등록된다
→ build_site.py build "<메모>"   manifest · latest · index · history · index.html
→ Artifact 게시(files = build_site.py files)   한 번의 게시가 한 버전이다
→ 게시본 확인                  list files 의 sha256 · list assets 의 id
```

- **원자성.** latest · manifest · index.html 은 같은 게시 안에서 함께 바뀐다. 중간에 멈추면 게시를 하지 않으므로 이전 확정 버전이 그대로 남는다.
  - 자산만 올라가고 게시가 안 된 경우, 그 자산은 아무도 가리키지 않을 뿐이다. 다음 실행에서 등록을 이어 가면 된다.
- **build 는 거절한다**(아무 파일도 바꾸지 않음):
  - 저장일 가운데 하나라도 등록되지 않았을 때
  - 원본 sha256 이 등록과 다를 때
  - data_version 이 정정 기록 수와 맞지 않을 때
- **멱등성.**
  - 같은 날짜를 다시 돌려도 결과는 같다. `build` 를 두 번 돌리면 모든 파일이 바이트 단위로 같다(시험 `test_build_is_idempotent`).
  - 같은 내용을 다시 `register` 하면 그대로 둔다.
  - 같은 버전에 다른 내용을 `register` 하면 거절한다.
- **PARTIAL 정책.**
  - `archive_status` 가 COMPLETE 인 날짜만 latest 가 된다. 공식 regime 과 최신 화면은 바뀌지 않는다.
  - PARTIAL 저장은 지금처럼 `archive/partial/` 에 따로 남는다. daily 절차대로 배포하지 않는다.
  - 저장일 목록에 PARTIAL 날짜가 있으면 PARTIAL 표시가 붙은 채 보인다.
- **정정.**
  - `archive correct` 로 정정하면 superseded/ 에 원본이 남고 data_version 이 +1 된다. 새 버전 자산을 올린다.
  - 색인에는 `corrections`(정정 전 원본 파일 · sha256)와 `previous_versions`(이전 자산 주소 · sha256)가 남는다.
  - 이전 자산은 지우지 않는다.
  - 정정 기록 없이 확정본이 바뀌면 `prepare` 가 오류로 끝나고 `build` 가 거절한다.

## 5. 한도와 용량 예측

기준값은 다음과 같다.

| 항목 | 값 |
|---|---|
| 날짜별 배포 파일 | 최근 10개 평균 0.364 MB, 전체 평균 0.339 MB |
| 저장일 수 | 연 260일(화~토)로 넉넉하게 잡음 |
| raw 저장본 | 하루 1.6 MB |
| captures | 하루 약 2.2 MB |
| 화면 사진 | 하루 약 0.6 MB |

| | 1년 | 3년 | 5년 | 한도 |
|---|---:|---:|---:|---|
| 자산(날짜별 저장본, 0.37 MB × 260/년) | 96 MB · 260개 | 289 MB · 780개 | 481 MB · 1,300개 | 1,074 MB · 5,000개 (지금 크기로 약 11년) |
| 게시 파일(코드 + history + 색인) | 약 12 MB · 약 26개 | 약 33 MB · 약 48개 | 약 54 MB · 약 70개 | 버전당 256 MB · 511개 |
| 가장 큰 한 파일(event_history 1년) | 약 5.5 MB | 같음 | 같음 | 16 MB |
| index.html | 11 KB | 11 KB | 11 KB | 16 MB |
| GitHub 작업 트리 증가(저장본 · captures · 사진) | 약 1.2 GB | 약 3.5 GB | 약 5.9 GB | 파일당 100 MB · 저장소 권장 5 GB 이하 |
| GitHub 압축 저장(.git) 증가 | 약 0.38 GB | 약 1.1 GB | 약 1.9 GB | |

- GitHub 쪽이 가장 먼저 부담이 된다. 이유는 저장본이 아니라 captures(하루 약 2.2 MB)와 화면 사진(하루 약 0.6 MB, JPEG 는 압축이 안 됨)이다.
- 대안으로 Git LFS, 오래된 captures 압축 묶음, 별도 저장소가 있다. 어느 쪽이든 보존 원칙과 관련되므로 사용자가 정할 일이다(남은 과제).

## 6. 보안 · 공개 범위

- 저장소 공개 여부(public)와 아티팩트 공유 설정("링크가 있는 사람")은 바꾸지 않았다.
- 배포 데이터를 볼 수 있는 범위는 이전과 같다. 예전에도 모든 데이터가 HTML 안에 있어, 아티팩트를 열 수 있는 사람은 다 볼 수 있었다.
- 자산(`/_blob/`)도 아티팩트를 열 수 있는 사람만 받는다.
- HTML · JS 에는 API 키 · 토큰이 없다. 외부 호스트로 요청하지 않고 같은 출처의 파일만 읽는다.
- 인증이 필요한 수집(FRED · KRX 등)은 지금처럼 서버 쪽 수집기에서만 키를 쓴다.

## 7. 되돌리기

1. **아티팩트 버전 되돌리기.** V141(마지막 한 파일 배포본)과 V142(V141 과 같은 내용, 자산 저장소만 켬)가 아티팩트 버전 기록에 있다.
   - 같은 HTML 을 다시 게시하면 된다: `build_bundle.py` 로 다시 만들거나 백업본을 쓴다.
   - 백업본: 백업 브랜치의 `tools/daily_snapshot/build_bundle.py` 결과, sha256 `561fd0d3…`.
2. **코드 되돌리기.** 백업 브랜치는 `claude/backup-pre-data-split-20261208` (커밋 `0fe69e4`)이다. 옛 빌더 `build_bundle.py` 는 지우지 않았다.
3. **특정 날짜 배포 되돌리기.** build 는 저장소 상태와 registry.json 만으로 결정된다. 그 커밋을 꺼내 `build_site.py build` → 게시하면 그때 화면이 그대로 나온다. 자산은 지우지 않으므로 옛 주소도 계속 열린다.
4. **데이터.** archive 원본은 이번 작업에서 한 바이트도 바뀌지 않았다. 바뀌지 않았다는 것은 `git diff` 로 확인할 수 있다.

## 8. 검증 명령

```
python tools/site/build_site.py verify --legacy <V141.html>   # 42개 전수: 원본 ↔ 배포 파일, 옛 배포본 40개 ↔ 새 파일, 옛 LIVE ↔ 최신
python -m pytest tests/test_site_build.py                    # 순서 · 거절 · PARTIAL · 정정 · 멱등성
cd frontend && npx vitest run src/__tests__/archive.test.tsx  # 날짜 탐색 · 실패 시 다시 시도
```
