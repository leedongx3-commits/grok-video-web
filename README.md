# 🎬 Grok 영상 스튜디오 (`grok-video-web`)

Google 로그인 뒤에만 열리는 개인용 **Grok 영상 생성 웹앱**입니다.
GitHub Pages(정적 프런트엔드) + 비공개 중계 서버 `ai-office-relay` 조합으로 동작하며,
**xAI API 키는 이 저장소에 없고 중계 서버의 환경변수(`XAI_API_KEY`)에만** 있습니다.

- 주소: https://leedongx3-commits.github.io/grok-video-web/
- 포털 홈: https://leedongx3-commits.github.io/

## 기능

- **Google 로그인 게이트** — `ai-office-relay` 의 `POST /api/auth/google` 로 ID 토큰을 확인하고 24시간 세션 토큰을 발급받습니다. 세션은 `sessionStorage` 에만 보관합니다.
- **영상 생성 폼** — 프롬프트, 모델(3종), 길이(5초/10초), 해상도(480p/720p), 화면비(16:9 · 9:16 · 1:1)
- **사진 첨부 (Image-to-Video, 선택)** — 생성 카드 안의 "사진 첨부" 칸에 탭해서 고르거나(모바일) 끌어다 놓기(데스크톱). `JPG · PNG · WebP` 지원, 썸네일·크기·해상도 미리보기와 × 해제 버튼, 큰 사진은 브라우저 `<canvas>`에서 최대 긴 변 1280px · JPEG 품질 0.85로 자동 축소(서버에 `image_data_url` 로 전달, 5MB 상한).
  - 사진을 첨부하면 xAI 문서상 프롬프트는 선택(비워 두면 사진만으로 생성), 화면비 선택은 무시되고 사진 비율 그대로 출력됩니다.
  - 사진은 생성 요청에만 쓰이고 `localStorage` 에는 저장하지 않으며, 최근 생성 목록에는 `📷 사진 첨부` 배지와 `사진 비율` 표시만 남습니다.
- **예상 비용 표시** — xAI 공식 단가 기준(2026-12 docs.x.ai):
  | 모델 | 480p | 720p |
  | --- | --- | --- |
  | `grok-imagine-video-1.5-lite` (기본) | $0.02/초 | $0.03/초 |
  | `grok-imagine-video` | $0.05/초 | $0.07/초 |
  | `grok-imagine-video-1.5` | $0.08/초 | $0.14/초 |
  - 예: 1.5-lite · 480p · 10초 = 약 $0.20
  - 사진 첨부 시 이미지 입력 비용 추가: 1.5-lite · 1.5 $0.01/장, Video $0.002/장 (예: 1.5-lite · 480p · 5초 + 사진 = 약 $0.11)
  - 실제 과금은 생성이 끝날 때 xAI 응답의 `usage.cost_in_usd_ticks` 기준 금액을 표시합니다.
- **상태 폴링** — 5초 간격으로 `GET /api/grok-video/status/{request_id}` 를 조회해 진행률·완료·실패·만료를 보여 줍니다.
- **결과** — 완료 시 `<video controls playsinline>` + 새 탭에서 열기 / 다운로드 링크 (xAI 영상 URL 은 임시 주소)
- **최근 생성 목록** — 이 브라우저 `localStorage` 에만 저장(프롬프트·모델·상태·영상 링크·시간), 개별 삭제 가능, 새로 고침해도 진행 중 항목은 폴링 재개
- **xAI 콘솔 잔액 확인 링크** — https://console.x.ai/team/9dd8bd5b-59e7-4067-8d08-3b123c6a0056

## 구조

```
index.html   화면 (로그인 게이트 + 생성 폼 + 진행/결과 + 최근 목록)
config.js    GOOGLE_CLIENT_ID(공개 값) · RELAY_BASE_URL
app.js       로그인, 폼, 비용 계산, 5초 폴링, localStorage
styles.css   모바일 우선, 라이트/다크 모드
```

## 서버 API (ai-office-relay, 인증 필요)

| 메서드 | 경로 | 설명 |
| --- | --- | --- |
| POST | `/api/grok-video/generate` | `{prompt, model, duration, resolution, aspect_ratio, image_data_url?}` → `{request_id, has_image, aspect_ratio, ...}` · `image_data_url` = `data:image/(jpeg|png|webp);base64,...` |
| GET | `/api/grok-video/status/{request_id}` | 정리된 `status`(pending/done/failed/expired), `video_url`, `cost_usd`, `error` |

## 보안 메모

- 이 저장소에는 개인 이메일·API 키·비밀값이 들어가지 않습니다. `GOOGLE_CLIENT_ID` 는 공개 OAuth 클라이언트 ID 입니다.
- 로그인은 서버의 허용 이메일 목록과 Google 토큰 검증을 통과한 계정만 가능합니다.
- 영상 생성 API 는 `Authorization: Bearer <세션 토큰>` 이 없으면 `401` 을 돌려줍니다.
