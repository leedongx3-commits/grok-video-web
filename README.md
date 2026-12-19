# 🎬 Grok 영상 스튜디오 (`grok-video-web`)

Google 로그인 뒤에만 열리는 개인용 **Grok 영상 생성 · 사진 수정 웹앱**입니다.
GitHub Pages(정적 프런트엔드) + 비공개 중계 서버 `ai-office-relay` 조합으로 동작하며,
**xAI API 키는 이 저장소에 없고 중계 서버의 환경변수(`XAI_API_KEY`)에만** 있습니다.

- 주소: https://leedongx3-commits.github.io/grok-video-web/
- 포털 홈: https://leedongx3-commits.github.io/

## 화면

상단 탭으로 두 가지 작업을 오갑니다: **🎬 영상 만들기** | **🖼️ 사진 수정** (선택은 탭 `sessionStorage`에만 기억).

### 🎬 영상 만들기

- **Google 로그인 게이트** — `ai-office-relay` 의 `POST /api/auth/google` 로 ID 토큰을 확인하고 24시간 세션 토큰을 발급받습니다. 세션은 `sessionStorage` 에만 보관합니다.
- **영상 생성 폼** — 프롬프트, 모델(3종), 길이(**5초 / 10초 / 15초**), 해상도(480p/720p), 화면비(16:9 · 9:16 · 1:1)
- **사진 첨부 (Image-to-Video, 선택)** — 생성 카드 안의 "사진 첨부" 칸에 탭해서 고르거나(모바일) 끌어다 놓기(데스크톱). `JPG · PNG · WebP` 지원, 썸네일·크기·해상도 미리보기와 × 해제 버튼, 큰 사진은 브라우저 `<canvas>`에서 최대 긴 변 1280px · JPEG 품질 0.85로 자동 축소(서버에 `image_data_url` 로 전달, 5MB 상한).
  - 사진을 첨부하면 xAI 문서상 프롬프트는 선택(비워 두면 사진만으로 생성), 화면비 선택은 무시되고 사진 비율 그대로 출력됩니다.
  - 사진은 생성 요청에만 쓰이고 `localStorage` 에는 저장하지 않으며, 최근 생성 목록에는 `📷 사진 첨부` 배지와 `사진 비율` 표시만 남습니다.
- **예상 비용 표시** — xAI 공식 단가 기준(2026-12 docs.grok.com):
  | 모델 | 480p | 720p |
  | --- | --- | --- |
  | `grok-imagine-video-1.5-lite` (기본) | $0.02/초 | $0.03/초 |
  | `grok-imagine-video` | $0.05/초 | $0.07/초 |
  | `grok-imagine-video-1.5` | $0.08/초 | $0.14/초 |
  - 예: 1.5-lite · 480p · 10초 = 약 $0.20, **15초 = 약 $0.30** (+사진 $0.01 = $0.31)
  - 사진 첨부 시 이미지 입력 비용 추가: 1.5-lite · 1.5 $0.01/장, Video $0.002/장
  - 실제 과금은 생성이 끝날 때 xAI 응답의 `usage.cost_in_usd_ticks` 기준 금액을 표시합니다.
- **상태 폴링** — 5초 간격으로 `GET /api/grok-video/status/{request_id}` 를 조회해 진행률·완료·실패·만료를 보여 줍니다.
- **결과** — 완료 시 `<video controls playsinline>` + 새 탭에서 열기 / 다운로드 링크 (xAI 영상 URL 은 임시 주소)
- **➕ 이어서 연장 (Video Extension)** — 완성된 영상 아래에 이어질 장면 프롬프트와 **+5초 / +6초 / +10초** 선택, 예상 비용이 나옵니다. `POST /api/grok-video/extend` → 기존 status 폴링으로 이어 붙은 하나의 영상이 됩니다.
  - xAI 는 **`grok-imagine-video` 모델만** 연장을 지원하고, 원본 `.mp4` **2~15초**, 더하는 뒷부분 **2~10초**, 원본 비율·해상도를 따라갑니다(최대 720p).
  - 예상 비용 = 더한 길이 × 원본 해상도 출력 단가(480p $0.05/초 · 720p $0.07/초) + **원본 길이 × 비디오 입력 $0.01/초**. 예: 10초 480p + 5초 = $0.25 + $0.10 = 약 $0.35. (xAI 는 연장 요금을 한시 할인가로 안내)
  - 원본이 15초를 넘는(이미 길게 연장된) 영상은 안내만 하고 버튼을 막습니다.
- **최근 생성 목록** — 이 브라우저 `localStorage` 에만 저장(프롬프트·모델·상태·영상 링크·시간), 개별 삭제 가능, 새로 고침해도 진행 중 항목은 폴링 재개. 연장 항목은 `➕ 연장 +N초` 배지.
- **xAI 콘솔 잔액 확인 링크** — https://console.x.ai/team/9dd8bd5b-59e7-4067-8d08-3b123c6a0056

### 🖼️ 사진 수정 (Image-to-Image)

- **사진 여러 장 올리기 (최대 5장)** — 탭해서 고르기(한 번에 여러 장) · 끌어다 놓기 · "＋ 사진 더 추가". 각 사진은 브라우저 `<canvas>`에서 긴 변 1280px · JPEG 0.82로 자동 축소합니다(5장 합계도 서버 상한 8MB 안에 넉넉히 들어가게).
  - 각 썸네일에 **`1번 · 원본`**, **`2번 · 참고`**, `3번 · 참고` … 번호 배지가 붙습니다. **1번(원본)** 이 고칠 사진이고 2번부터는 그 안에 넣을 참고 사진입니다.
  - **`⬆ 원본으로`** 버튼으로 어느 사진이든 1번으로 올릴 수 있고, **`←`/`→`** 로 순서를 바꾸고, **`×`** 로 하나씩 뺍니다.
- **명령 문구** — 필수 1~2000자. 2장 이상이면 예시가 바뀝니다: "예: 1번 사진의 인물은 그대로 두고, 2번 사진의 선글라스를 자연스럽게 씌워 줘". "1번 사진"·"2번"처럼 번호로 적으면 서버가 xAI 가 알아듣는 `<IMAGE_0>`·`<IMAGE_1>` 형식으로 바꿔 보냅니다.
- **모델** — `grok-imagine-image`(기본) / `grok-imagine-image-2.0` (2.0 은 서버가 1K · Low 로 고정)
- **예상 비용** — 편집은 **입력 사진 N장 + 출력 1장** 과금(2026-12-17 docs.grok.com/developers/pricing):
  | 모델 | 입력 | 출력 | 1장 | 2장 | 3장 |
  | --- | --- | --- | --- | --- | --- |
  | `grok-imagine-image` (기본) | $0.002/장 | $0.02 | $0.022 | $0.024 | $0.026 |
  | `grok-imagine-image-2.0` | $0.01/장 | $0.04 (1K·Low) | $0.05 | $0.06 | $0.07 |
- **결과 카드** — Before(1번 원본) / After(수정본) 나란히 비교, **↗ 새 탭에서 열기**(blob URL) · **⬇ 다운로드**, 실제 과금(응답의 `cost_usd`), xAI 보정 프롬프트가 있으면 표시.
- **🎬 이 사진으로 영상 만들기** — 수정본을 그대로 `영상 만들기` 탭의 사진 첨부 칸으로 옮겨 줍니다(긴 변 1280px로 다시 축소). 응답이 URL만 준 경우 브라우저가 다른 출처에서 받지 못하면(CORS) 우클릭/길게 눌러 저장하라고 안내합니다.
- **최근 사진 수정** — `localStorage` 에 **메타데이터만** 저장(명령·모델·입력 장수·크기·과금·시간). 사진과 편집 이미지는 용량을 아끼려고 저장하지 않고 이 탭(세션)에만 잠시 둡니다. 새로 고침 후에는 기록만 보이고 이미지는 미보관 안내가 나옵니다.

## 구조

```
index.html   화면 (로그인 게이트 + 모드 탭 + 영상 만들기 + 사진 수정)
config.js    GOOGLE_CLIENT_ID(공개 값) · RELAY_BASE_URL
app.js       로그인, 모드 전환, 폼, 비용 계산, 5초 폴링, 사진 축소, localStorage
styles.css   모바일 우선, 라이트/다크 모드
```

## 서버 API (ai-office-relay, 인증 필요)

| 메서드 | 경로 | 설명 |
| --- | --- | --- |
| POST | `/api/grok-video/generate` | `{prompt, model, duration(1~15), resolution, aspect_ratio, image_data_url?}` → `{request_id, has_image, aspect_ratio, ...}` |
| POST | `/api/grok-video/extend` | `{prompt, model:"grok-imagine-video", video_url, duration(2~10)}` → `{request_id, is_extension:true, ...}` (기존 status 로 폴링) |
| GET | `/api/grok-video/status/{request_id}` | 정리된 `status`(pending/done/failed/expired), `video_url`, `video_duration`, `cost_usd`, `error` |
| POST | `/api/grok-image/edit` | `{prompt, model, image_data_urls:[1~5장]}` (또는 `image_data_url`) → `{model, image_count, image_url, b64_json, mime_type, revised_prompt, cost_usd}` |

## 보안 메모

- 이 저장소에는 개인 이메일·API 키·비밀값이 들어가지 않습니다. `GOOGLE_CLIENT_ID` 는 공개 OAuth 클라이언트 ID 입니다.
- 로그인은 서버의 허용 이메일 목록과 Google 토큰 검증을 통과한 계정만 가능합니다.
- 생성·연장·사진 수정 API 는 `Authorization: Bearer <세션 토큰>` 이 없으면 `401` 을 돌려줍니다.
- 사진은 요청에만 실려 xAI 로 가고 이 저장소·`localStorage` 에 남지 않습니다.
