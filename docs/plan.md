# Plan: 예매 상태 전이 동시성 문제 수정

작성일: 2026-12-05
상태: 승인됨 (2026-12-05, U1=A · U2=결정적 테스트 보강 · U3=둘 다 · 연장 job 별도 jobId)
기준 커밋: 6339d40
(이전 plan: 고객센터 게시판 백엔드 — 2026-07-02 완료, git 히스토리 참고)

---

## 0. 사전 검증 결과

### 의심 항목

| # | 항목 | 판정 | 근거 (6339d40 기준) |
|---|------|------|------|
| 1-a | handleWebhook check-then-act | **존재** | `reservation.service.ts:147` `findReservationById` → `:151` `if (reservation.status !== 'PENDING') return;` → `:154` 무조건부 `updateReservationAndPaymentInTx` (where: `{ id }`만, 상태 조건 없음). 실패 분기(`:176`)도 같고, 이후 `releaseStock`(`:183`)이 무조건 실행됨 → 실패 webhook과 만료가 겹치면 **재고가 두 번 복구됨 (초과 판매)** |
| 1-b | 만료 워커 check-then-act + 트랜잭션 없음 | **존재** | `reservation.worker.ts:48~49` 조회, PENDING 확인 → `:52` `updateReservationStatus(EXPIRED)`, `:53` `updatePaymentStatus(FAILED)`를 트랜잭션 없이 따로 실행 → `:56` 무조건 `releaseStock` |
| 1-c | cancelReservation check-then-act + 재고 복구가 먼저 | **존재** | `reservation.service.ts:92~95` 조회와 확인 → `:98` **`releaseStock`이 상태 변경보다 먼저 실행됨** → `:105` job 제거 → `:108~109` 예매·결제 상태를 트랜잭션 없이 따로 업데이트. DONE이 함께 오면 CONFIRMED인데 재고도 복구되고, 마지막 쓰기에 따라 상태가 CANCELLED로 덮어써질 수도 있음 |
| 1-d | extendReservation check-then-act | **존재 (생각보다 심각)** | `reservation.service.ts:113~117` 조회 후 PENDING·`extendedAt`을 확인함. `:137`에서 `updateReservationStatus(id, 'PENDING', new Date())`가 **status를 PENDING으로 다시 씀**. 그 사이 만료나 DONE이 반영됐다면 EXPIRED/CONFIRMED 예매가 **PENDING으로 되살아남**. 또한 동시 연장 2건이 모두 `extendedAt == null`을 통과해 연장이 2회 될 수 있음 |
| 2 | 확정 트랜잭션과 잔량 차감 분리 | **존재** | `reservation.service.ts:154~160` 배열 `$transaction` 실행, `:163~166`의 `decrementZoneRemainQuantity`는 트랜잭션 밖 |
| 3 | 종료된 예매에 DONE이 오면 기록 없이 return | **존재** | `reservation.service.ts:151`이 CONFIRMED 재전송(정상 멱등)과 EXPIRED/CANCELLED 상태의 DONE(결제됐는데 표 없음)을 구분하지 않고 둘 다 조용히 return함 |
| 4 | webhook 컨트롤러가 Authorization 헤더를 로깅 | **존재 (줄 번호 다름)** | `payment.controller.ts`는 33줄이라 165번째 줄이 없음. 실제 위치는 **`:10`** `logger.info({ authorization: req.headers.authorization }, ...)` |
| 5 | 만료 로직이 Worker 안의 익명 함수 | **존재** | `reservation.worker.ts:44~63` |
| 6 | 워커가 console 사용 | **존재** | `reservation.worker.ts:68`, `queue.worker.ts:37, 73, 82`, `concertStatus.worker.ts:20(console.log), 27` |

### 추가 확인 (항목 4 관련, 범위 결정 필요)

- `src/index.ts:30` `app.use(pinoHttp({ logger }))`가 pino-http 기본 req serializer로 **모든 요청의 헤더를 로깅함**. 그래서 webhook뿐 아니라 일반 API 요청의 `Authorization: Bearer <accessToken>`도 로그에 남음. `src/utils/logger.ts`에는 `redact` 설정이 없음. → Unknowns U3 참고

### 범위 밖 발견 (같은 종류의 조회 → 확인 → 변경 문제, 이번 범위에 넣지 않음)

| 위치 | 문제 |
|------|------|
| `post.service.ts:22~27` deletePost | PENDING을 확인한 뒤 삭제함. 그 사이 답변이 등록되면 ANSWERED 문의가 삭제되고 Reply도 cascade로 사라짐 |
| `post.service.ts:36~43` createReply | reply 존재를 확인한 뒤 생성함. 동시 요청이면 `Reply.postId @unique` 위반(P2002)이 나서 409가 아니라 500이 됨 |
| `auth.service.ts:97~109` refresh | 토큰을 조회한 뒤 `delete`함. 동시 refresh 시 두 번째 요청에서 `delete`가 P2025를 던져 401이 아니라 500이 됨 |
| `concert.service.ts:70~79` adminUpdateZone | `existing.totalQuantity`로 delta를 계산한 뒤 update함. 동시 수정 시 delta가 틀어짐. 별개로 `concertZone.repository.ts:33~35`의 `updateZone`이 `remainQuantity = totalQuantity`로 **덮어써서** 이미 판매된 수량이 DB에서 사라짐 (Redis는 delta 방식이라 둘이 어긋남) |
| `queue.service.ts:115~126` admitNextUser | `countAdmitted`를 확인한 뒤 `setAdmittedKey`함. 5초 cron과 만료 워커가 동시에 호출하면 2명이 입장될 수 있음 |
| `queue.service.ts:106~112` expireDisconnect | reconnect 키를 확인한 뒤 제거함. 확인 직후 재접속하면 복원 직후 대기열에서 빠질 수 있음 |
| 기타 console 사용 | `src/index.ts:54, 57, 59`, `src/middlewares/error.middleware.ts:23` (워커 아님) |

---

## 1. 수정 방향 검토

### 제안안 채택, 보완점 5개

제안한 "PENDING일 때만 바꾸는 조건부 전이 함수 + 전이에 성공한 쪽만 부수효과 실행" 방식을 그대로 채택한다.
PostgreSQL의 `UPDATE ... WHERE id = $1 AND status = 'PENDING'`은 READ COMMITTED에서도 행 락을 기다린 뒤 WHERE 조건을 다시 평가한다. 그래서 동시에 들어온 요청 중 정확히 한 건만 `count = 1`을 받는다. 다른 대안은 다음 이유로 고르지 않았다.
- `SELECT ... FOR UPDATE`(`$queryRaw`): raw SQL이 필요하고 결과는 같음
- version 컬럼 낙관적 락: 스키마 변경이 필요함
- Redis 분산 락: DB 상태가 진실의 원천인데 락을 별도 시스템에 두면 장애 지점만 늘어남

**보완 1 — 연장도 조건부 전이로 바꾼다 (제안안에 빠져 있음).**
`extendReservation`의 `:137`이 status를 PENDING으로 덮어써 예매를 되살리는 문제가 가장 심각하다.
`updateMany({ where: { id, status: 'PENDING', extendedAt: null }, data: { extendedAt } })`로 연장 권한을 먼저 선점하고, count가 0이면 거부한다. status는 쓰지 않는다. 연장 후 `EXPIRE`가 0을 반환하면(이미 lock이 사라짐) 400으로 응답한다.

**보완 2 — job 제거는 best-effort로 한다.**
BullMQ `job.remove()`는 job이 active 상태(만료 워커가 지금 처리 중)이면 예외를 던진다. 경합에서 진 만료 job이 active인 동안 이긴 쪽(webhook/취소)이 job을 제거하려 하면 이미 커밋한 요청이 500으로 끝난다. → `removeReservationExpiryJob`을 try/catch로 감싸고 warn 로그만 남긴다. 진 job은 조건부 전이에서 no-op이 되므로 안전하다.

**보완 2-1 — 연장 job은 별도 jobId로 등록한다 (승인 시 추가).**
연장 경로에서 기존 job 제거가 best-effort로 실패하면, 같은 jobId(`expiry_{id}`)로 다시 add해도 BullMQ가 중복으로 보고 무시한다. 그러면 연장된 만료 job이 사라진다. 그래서 다음과 같이 바꾼다.
- 원래 job은 `expiry_{id}`, 연장 job은 `expiry_{id}_ext`로 등록한다. payload에 `jobKind: 'original' | 'extended'`를 추가하고, 필드가 없는 기존 job은 original로 본다
- extend 순서: `claimExtension` → `extendLock` → **ext job add** → 원래 job 제거(best-effort). 제거보다 add를 먼저 해서, 어느 시점에 실패하더라도 만료 job이 최소 하나는 남게 한다
- 원래 job 제거가 실패해 원래 job이 예정대로 실행되는 경우: `expireReservation`은 `jobKind === 'original'`이고 `extendedAt != null`이며 **ext job이 큐에 실제로 있을 때만** skip한다. ext job이 없으면(ext add 실패 등) 원래 job이 만료를 처리하므로 PENDING 예매가 영영 남는 일은 없다
- 확정·취소·실패 webhook, 사용자 취소, 만료 승리 시 `expiry_{id}`와 `expiry_{id}_ext`를 **둘 다** best-effort로 제거한다 (`removeReservationExpiryJobs(id)`)

**보완 2-2 — 연장 ∥ 원래 job 만료를 DB 행에서 상호 배제한다 (2단계 후 승인, 2-1의 "ext job 존재 확인"을 대체).**
- 원래 job(`jobKind` 없음 또는 `'original'`)의 만료 전이 조건은 `status = PENDING AND extendedAt IS NULL`, `_ext` job은 `status = PENDING`
  → 연장 권한 확보(`extendedAt` 기록)와 원래 job 만료가 같은 행의 조건부 UPDATE라 둘 중 하나만 성공한다
- 연장 순서: **`_ext` job 등록 → 권한 확보(claimExtension) → lock 연장 → 원래 job 제거(best-effort)**
  - 권한 확보에 실패해도 `_ext` job은 지우지 않는다 (동시 연장에서 진 쪽이 이긴 쪽의 같은 jobId job을 지우는 것 방지. 남은 job은 실행돼도 조건부 전이라 no-op이거나 어차피 만료될 예매를 만료시킴)
  - 권한은 확보했지만 lock이 이미 없으면(EXPIRE = 0) 400을 응답한다. 이 예매는 원래 job으로는 만료되지 않고 `_ext` job이 만료시킨다 (AC25-d)
- 이에 따라 `expireReservation`에서 "ext job이 큐에 있는지 조회"하는 로직은 두지 않는다

**보완 3 — 부수효과에는 payload가 아니라 DB 값을 쓴다.**
전이 함수가 전이된 예매(`concertZoneId`, `userId`, `quantity`, `concertZone.concertId`)를 반환하게 하고, `releaseStock` 등은 그 값을 쓴다. 만료 job payload는 생성 시점의 스냅샷이라 진실의 원천이 아니다.

**보완 4 — 종료된 예매에 온 DONE과 정상 재전송을 구분한다.**
- 현재 CONFIRMED + DONE → 정상 재전송: 조용히 200
- 현재 EXPIRED/CANCELLED + DONE → **이상 상태**: `logger.error({ reservationId, paymentKey, currentStatus }, ...)`를 남기고 200 응답 (Toss 재시도 폭주 방지). 기록 방식은 U1 결정이 필요함

**보완 5 — DB와 Redis는 한 트랜잭션으로 묶을 수 없다.**
DB 전이 커밋 후 `releaseStock`이 실패하거나 프로세스가 죽으면 재고 **일부가 영구 유실**된다 (덜 파는 쪽). 지금처럼 두 번 복구되는 경우(초과 판매)보다 안전한 실패 방향이라 받아들인다. 대신 `logger.error`로 남긴다 (createReservation의 기존 패턴과 같음). 주기적으로 맞춰 주는 재조정(reconciliation) 배치는 범위 밖이다.

### 전이 함수 설계 (repository)

```typescript
// reservation.repository.ts
type TransitionTarget =
  | { to: 'CONFIRMED'; paymentKey: string; paidAt: Date }   // Payment DONE + remainQuantity 차감
  | { to: 'EXPIRED'; requireNotExtended: boolean }           // Payment FAILED. 원래 job은 true (보완 2-2)
  | { to: 'CANCELLED'; paymentStatus: 'CANCELLED' | 'FAILED' };

/** PENDING일 때만 전이. 성공 시 전이된 예매 반환, 이미 다른 상태면 null */
export async function transitionFromPending(id: string, target: TransitionTarget)
  : Promise<TransitionedReservation | null>
// 내부: prisma.$transaction(async (tx) => {
//   const { count } = await tx.reservation.updateMany({ where: { id, status: 'PENDING' }, data: { status } });
//   if (count === 0) return null;
//   await tx.payment.update(...);
//   if (to === 'CONFIRMED') await tx.concertZone.update({ remainQuantity: { decrement } });
//   return tx.reservation.findUniqueOrThrow({ where: { id }, include: { concertZone: true } });
// })

export async function claimExtension(id: string, at: Date): Promise<boolean> // count === 1
```

### 호출 측 흐름

| 호출자 | 전이 성공 시 | 전이 실패(null) 시 |
|--------|-------------|------------------|
| webhook DONE | deleteLock → job 2개 제거(best-effort) | 현재 상태 조회: CONFIRMED → 무시 / EXPIRED·CANCELLED → `logger.error` + Payment에 paymentKey만 저장, status 유지 (U1=A) |
| webhook CANCELLED/FAILED/EXPIRED | releaseStock → job 2개 제거 | 무시 |
| `expireReservation(payload)` (워커에서 분리, export) | (전이 조건: 원래 job은 `extendedAt IS NULL` 추가, 보완 2-2) releaseStock → job 2개 제거 → admitNextUser → `queue:expired` emit | 무시 |
| cancelReservation | (소유권 404/403 확인 후) 전이 → **그 다음** releaseStock → job 2개 제거 | 400 "결제 대기 중인 예매만 취소할 수 있습니다" (기존 응답 유지) |
| extendReservation | `_ext` job add → claimExtension → extendLock(0이면 400) → 원래 job 제거(best-effort) | PENDING 아님 400 / 이미 연장 409 (기존 응답 유지). `_ext` job은 지우지 않음 |

---

## Scope

### 수정 파일

- `src/repositories/reservation.repository.ts` — `transitionFromPending`, `claimExtension` 추가. `extendLock`이 EXPIRE 결과(boolean)를 반환하도록 변경. 사용처가 사라진 `updateReservationAndPaymentInTx`·`decrementZoneRemainQuantity`·`updatePaymentStatus` 정리 (grep으로 참조 0건을 확인한 뒤 삭제)
  - `updateReservationStatus`는 `createReservation`의 롤백 경로(`:36, :43, :69`)에서 계속 사용하므로 유지. 다만 `extendedAt` 파라미터는 연장 경로가 빠지면 제거
- `src/services/reservation.service.ts` — `handleWebhook`, `cancelReservation`, `extendReservation`을 전이 함수 기반으로 재작성
- `src/queues/workers/reservation.worker.ts` — `export async function expireReservation(payload)` 분리, Worker는 이를 호출만 함. `addReservationExpiryJob`에 `jobKind` 지원(`expiry_{id}` / `expiry_{id}_ext`), job 2개 best-effort 제거(`removeReservationExpiryJobs`). `console.error`를 logger로 교체
- `src/utils/logger.ts` — `redact: ['req.headers.authorization', 'req.headers.cookie']` 추가 (U3)
- `src/queues/workers/queue.worker.ts`, `src/queues/workers/concertStatus.worker.ts` — console을 logger로 교체 (항목 6)
- `src/controllers/payment.controller.ts` — `:10` Authorization 로깅 제거 (항목 4)
- `tests/integration/reservation.concurrency.test.ts` (신규) — AC16~AC25. 기존 `reservation.test.ts`의 afterEach가 공용 구역 재고를 10으로 리셋하고 예매를 전부 지워 반복 간 불변식 누적 검증과 맞지 않아 파일을 분리함 (AC1~AC15 파일은 수정하지 않음)

### 범위 밖

- "0. 범위 밖 발견" 표의 모든 항목
- 스키마 변경 (U1 결정이 B가 되면 별도 plan으로 분리)
- Redis/DB 재고 재조정 배치, Toss Webhook 서명 검증, Toss 환불 API 연동

---

## Acceptance Criteria

공통 정의:
- **재고 불변식**: 대상 구역에 대해 `Redis zone:{id}:stock == DB remainQuantity − Σ(quantity | status = PENDING)`
- **동시성 테스트**는 전용 구역(다른 테스트의 직접 재고 조작에 영향받지 않도록 새로 생성)을 쓰고, 시나리오마다 **20회 반복**한다. 매 반복 후 상태 단언과 재고 불변식을 검사한다
- 만료는 `expireReservation(payload)`를 직접 호출한다. webhook과 취소는 supertest HTTP 호출로 실행한다 (컨트롤러까지 포함해 검증)

| # | 시나리오 | 기대 결과 |
|---|---------|---------|
| AC16 | DONE webhook ∥ `expireReservation` (Promise.all) ×20 | 매 회 최종 상태가 정확히 한쪽만 반영됨. **CONFIRMED이면** Payment DONE·paymentKey 저장·remainQuantity −q·Redis 재고 변화 없음·lock 삭제. **EXPIRED이면** Payment FAILED·remainQuantity 변화 없음·Redis 재고 +q(1회만). webhook 응답은 항상 200. 재고 불변식 성립 |
| AC17 | DONE webhook ∥ 사용자 취소 DELETE ×20 | 정확히 한쪽만 반영됨. CONFIRMED이면 취소 응답 400, CANCELLED이면 취소 응답 200·Payment CANCELLED·Redis +q(1회만). 재고 불변식 성립 |
| AC18 | FAILED webhook ∥ `expireReservation` ×20 | 최종 상태가 CANCELLED 또는 EXPIRED 중 하나. **Redis 재고 복구가 정확히 1회** (두 번 복구 없음). 재고 불변식 성립 |
| AC19 | 사용자 취소 ∥ `expireReservation` ×20 | 정확히 한쪽만 반영됨. 재고 복구 정확히 1회. 재고 불변식 성립 |
| AC20 | 연장 ∥ `expireReservation` ×20 (lock TTL ≤ 60 상태로 준비) | 최종 상태가 EXPIRED이면 이후 **PENDING으로 되살아나지 않음**. 연장 응답이 200이면 상태 PENDING·extendedAt 설정. 재고 불변식 성립 |
| AC21 | 동일 예매 연장 2건 동시 ×20 | 정확히 1건만 200, 나머지는 409 또는 400 (2단계 후 결정: 이긴 쪽이 TTL을 300초로 늘린 뒤 진 쪽이 TTL 검사에서 400을 받는 순서가 정상적으로 생김). **연장이 한 번만 적용됐는지 관찰 가능한 결과로 확인**: lock TTL ≤ 300초, `expiry_{id}_ext` job이 정확히 1개. ("extendedAt 1회 기록" 단언은 수정 전 코드에서도 검출 0회라 검증력이 없어 삭제. 구현 호출 횟수 spy는 쓰지 않음) |
| AC22 | EXPIRED(또는 CANCELLED) 예매에 DONE webhook | 200, Reservation 상태는 EXPIRED 그대로, **Payment status는 FAILED 그대로이고 paymentKey만 저장됨**, remainQuantity·Redis 재고 변화 없음, `logger.error`가 reservationId·paymentKey와 함께 1회 호출됨 (spy) |
| AC23 | CONFIRMED 예매에 DONE webhook 재전송 | 200, 아무 변화 없음, `logger.error` 호출 없음 (정상 멱등 회귀 방지) |
| AC24 | Authorization 헤더 로그 미기록 | (a) webhook 요청: 컨트롤러 로그 호출 인자 어디에도 헤더 값이 없음 (logger spy). (b) 일반 인증 API 요청(예: `GET /api/reservations`): pino 출력 스트림을 캡처해 Bearer 토큰 문자열이 없고 `[Redacted]`로 치환됐는지 확인 |
| AC25 | 연장 후 만료 job 존재 | (a) 연장 200 후 `expiry_{id}_ext` job이 delayed 상태로 큐에 있음. (b) 원래 job 제거 실패를 주입(spy)해도 ext job은 존재하고, 원래 job payload로 `expireReservation`을 호출하면 no-op (PENDING 유지, 재고 변화 없음). (c) ext job payload로 `expireReservation`을 호출하면 EXPIRED + 재고 복구 1회. (d) 연장 권한은 확보했지만 lock이 이미 없어 연장이 400을 받은 경우: 원래 job payload로 `expireReservation` → no-op(PENDING 유지, 재고 변화 없음), 이어서 `_ext` job payload로 `expireReservation` → EXPIRED + 재고 복구 정확히 1회 |

추가 완료 기준:
- 기존 77개 테스트 전부 통과 (`npm test`), 기존 AC1~AC15 기대값은 바꾸지 않음. 신규 AC16~AC25 전부 통과
- `npm run typecheck` 통과
- `grep -rn "console\." src/queues` 결과 0건
- TDD 기록: AC16~AC21을 먼저 작성해 **현재 코드에서 실패하는지 확인**하고, 몇 회 중 몇 회가 어떤 단언으로 실패했는지 progress.txt에 그대로 남긴다 (U2)

---

## Dependencies

- `reservation.repository.ts`의 `releaseStock`(Lua 원자화), `deleteLock`, `getLockTtl`, `extendLock`
- Prisma 인터랙티브 트랜잭션 `$transaction(async tx => ...)` — 기본 timeout 5s, maxWait 2s. pg pool 기본 `max: 10`(`DB_POOL_MAX`)
- `ReservationStatus`(PENDING/CONFIRMED/CANCELLED/EXPIRED), `PaymentStatus`(READY/DONE/CANCELLED/FAILED) enum — 기존 값만 사용
- `tests/testTeardown.ts`의 `closeTestConnections()` — 새 테스트도 afterAll 마지막 줄에서 호출하는 패턴 유지
- 반복 테스트가 만드는 delayed 만료 job 40여 개 — `afterAll`에서 해당 job을 제거하거나 `expiryQueue.drain(true)`로 정리 (다음 실행에 영향 없도록)

---

## Unknowns

- **U1 → 결정: A안.** 아래 선택지는 기록용으로 남긴다
- **U2 → 결정:** Promise.all 20회로 Red가 재현되지 않으면 `jest.spyOn`으로 조회 직후 지연을 주입하는 결정적 테스트를 추가한다
- **U3 → 결정:** 둘 다 적용 (컨트롤러 `:10` 삭제 + logger redact)

(원래 Unknowns)
- **U1. 종료된 예매에 DONE이 왔을 때 기록 방식**
  - A (권장, 스키마 변경 없음): `logger.error`로 남기고, Payment에 `paymentKey`만 저장 (status는 FAILED/CANCELLED 유지). "status ≠ DONE AND paymentKey IS NOT NULL" 조건으로 환불 대상을 조회할 수 있음. 지금은 실패 경로에서 paymentKey를 저장하지 않으므로 이 조합이 이상 건을 정확히 가리킴
  - B: `PaymentStatus`에 `REFUND_REQUIRED` 같은 값 추가 → 마이그레이션이 필요하므로 별도 plan
  - C: 로그만 남김
- **U2. 경합 재현 확률**: Promise.all 20회 반복이 실제 interleaving을 보장하지는 않는다. 현재 코드에서 AC16~AC21이 실패하지 않으면(Red 단계를 재현하지 못하면) `jest.spyOn`으로 조회 직후 지연을 주입하는 결정적 테스트를 추가할지 그 시점에 보고하고 결정한다
- **U3. pino-http 헤더 로깅**: 항목 4를 컨트롤러 `:10` 삭제만으로 처리할지, `logger.ts`에 `redact: ['req.headers.authorization', 'req.headers.cookie']`를 추가해 전체 요청 로그까지 막을지. 권장은 **둘 다**(redact 한 줄 추가). 다만 원래 목록에 없던 범위라 승인을 받아야 함
- **U4. 연장 ∥ 만료 시 응답** → 보완 2-2로 해소: 원래 job 만료와 연장 권한 확보는 행 단위로 상호 배제되므로, 연장이 권한을 확보했으면 원래 job은 만료시키지 못함. lock이 이미 없을 때(EXPIRE=0)는 400을 응답하고 `_ext` job이 만료 처리 (AC25-d)
- **U5. 테스트 시간**: 20회 × 6 시나리오. 개별 단계는 빠르지만 WSL 메모리 경합 시 기존 `beforeAll` 5초 타임아웃 이력이 있다(progress 07-17/07-18). 새 describe에는 넉넉한 timeout(예: 60s)을 명시

---

## Stop Conditions

0. 각 구현 단계가 끝날 때마다 변경 파일과 테스트 결과를 보고하고, 다음 단계 진행 확인을 받는다. git commit 없음
1. (해소됨) U1·U3 결정 완료
2. 기존 77개 중 하나라도 깨지고, 그 원인이 기존 AC1~AC15의 기대값 변경을 요구할 때 (테스트를 약화하지 않음)
3. 같은 테스트 실패나 타입체크 오류를 2회 수정해도 해결하지 못할 때
4. 동시성 테스트가 간헐적으로 실패하는데(flaky) 원인이 코드인지 환경(메모리 경합)인지 2회 시도 안에 판별하지 못할 때
5. 스키마 변경이 필요하다고 판단될 때 (이 plan 범위 밖)

---

## 구현 순서 (TDD)

1. `reservation.worker.ts` — `expireReservation` 분리만 한다 (동작 동일, 리팩토링). 기존 77개 통과 확인
2. AC16~AC21 테스트 작성 → 현재 코드에서 실패하는지 확인하고 기록. 재현되지 않으면 spyOn 지연 주입 테스트 추가 (U2)
3. repository `transitionFromPending`(EXPIRED의 `requireNotExtended` 포함) / `claimExtension` 추가. AC21 단언 보강(결정 1)
4. `expireReservation` → `handleWebhook` → `cancelReservation` → `extendReservation` 순으로 전환. 매 단계 단일 파일 테스트 실행
5. job 제거 best-effort + 연장 job 별도 jobId(보완 2-1), DB 값 기반 부수효과 적용. AC25 작성 → 통과
6. AC22~AC24 작성 → 컨트롤러 `:10` 제거 + logger redact + U1=A 구현
7. 워커 console → logger
8. 사용처 없는 repository 함수 정리 (grep으로 0건 확인)
9. 전체 `npm test` + `npm run typecheck`
10. progress.txt 기록, 리뷰는 서브에이전트에 위임

---

## SPEC.md 반영 제안 (이번 단계에서는 수정하지 않음)

SPEC.md에는 AC 번호 체계가 없다. AC 번호는 plan.md와 각 도메인 테스트 파일 안에서 이어진다 (`reservation.test.ts`는 AC1~AC15 사용 중). 따라서 예매 도메인 번호를 **AC16~AC25**로 이어 붙이고, SPEC.md에 다음 절을 추가할 것을 제안한다.

```
## 12. 예매 상태 전이 동시성 보장
- 예매 상태 전이(확정/만료/취소/연장)는 PENDING일 때만 조건부로 수행하며, 동시 요청 중 정확히 하나만 반영된다
- 재고 복구는 전이에 성공한 쪽에서만 1회 수행한다
- 불변식: Redis 재고 = DB remainQuantity − PENDING 예매 수량 합
- 종료된 예매에 도착한 결제 완료(DONE)는 이상 건으로 기록한다
- 검증: reservation.test.ts AC16~AC25
```

`features.json`은 수정 금지이므로 새 항목을 추가하지 않는다.

---

## 11. 리뷰 반영 (2026-12-05 사용자 결정, 설계 승인·구현 완료)

### 반영 대상
- 리뷰 1번 [중간]: 예매 생성 도중(Redis 선점 전후) 취소·실패 webhook이 끼어들면 받은 적 없는 재고를 돌려주거나(초과 판매), 다른 예매의 lock을 지우거나, 취소된 예매에 결제 레코드가 생기고 201이 나감
- 리뷰 2번 [낮음]: DONE 확정 후 lock 삭제 실패가 500으로 이어짐

### 목표 결과
1. 재고 복구는 해당 예매가 실제로 선점한 재고일 때만, 정확히 1회 일어난다 (초과 판매 없음)
2. 선점한 재고는 반드시 돌려받는다 (누수 없음)
3. 다른 예매의 lock을 지우지 않는다
4. 취소된 예매에 201이 나가지 않는다
5. 예매 생성 실패 시 되돌리는 코드(재고 부족 / 이미 선점 중 / 예외)는 조건부 전이로 처리한다
6. DONE 확정 후 lock 정리 실패는 요청을 실패시키지 않고 logger.warn만 남긴다

### 설계 제안 (상세는 사용자 보고 참고 — 승인 후 확정)
- **선점 기록 키** `reservation:{reservationId}:hold` (값 = 수량, TTL 없음)를 preempt Lua에서 재고 차감·lock 설정과 함께 원자적으로 만든다
  - 재고 복구 Lua: hold를 DEL해서 1이면 그 값만큼 INCRBY, lock은 값이 reservationId일 때만 DEL → 정확히 1회 복구
  - 확정 Lua: hold DEL(재고는 차감 유지) + lock은 값이 reservationId일 때만 DEL
  - lock 값만으로 판단하지 않는 이유: lock TTL(300초)이 만료 job(300초, 선점 후 등록)보다 먼저 끝나므로, 만료 시점에는 lock이 거의 항상 없다 → lock 값 조건만 두면 타이머 만료 때 재고가 영영 복구되지 않음
- **Payment를 예매 행과 함께 생성** (중첩 create) → "결제 레코드 없는 PENDING" 구간 제거, 생성 도중 취소돼도 Payment가 CANCELLED로 정확히 기록됨
- createReservation 끝에서 상태 재확인 후 정산: PENDING이면 201 / CANCELLED·EXPIRED면 재고 복구 Lua(hold 기준이라 중복 복구 없음) 후 409 / CONFIRMED면 확정 Lua
- 재고 부족(-1)·이미 선점 중(-2)·예외 롤백은 transitionFromPending(CANCELLED)로 변경
- 결정적 재현 테스트: R1·R1b(선점 전 행에 취소), R2(취소 후 생성 나머지 단계가 이어지는 경우 — createReservation의 선점 이후 단계를 함수로 분리해 테스트에서 직접 호출, 1단계 expireReservation 분리와 같은 방식)

### 재현 테스트 수정 전 결과
- R1 선점 전 예매 취소: **실패** — Redis 재고 100 → 102 (받은 적 없는 +q 복구, 초과 판매)
- R1b 다른 예매의 lock: **실패** — 다른 PENDING 예매의 lock이 삭제됨 (Expected holderId, Received null)

### 구현 결과
- hold 키 TTL: **24시간** 안전장치로 둠. 예매가 PENDING으로 있을 수 있는 최대 시간(선점 5분 + 연장 5분 = 10분)의 약 144배라,
  워커 장애로 만료 처리가 하루 가까이 늦어져도 재고를 돌려받고, 예상 못 한 경로로 남은 키(이미 error/warn 로그가 남는 경우)만 자동 정리된다
- 재현 테스트 수정 전 → 후: R1 실패(재고 100→102) → 통과 / R1b 실패(다른 예매 lock 삭제) → 통과 /
  R2 실패(201 응답 + 취소된 예매에 READY 결제 + lock 잔존, 재고는 두 버그가 상쇄돼 우연히 100) → 통과 /
  L1 실패(lock 정리 실패 시 500) → 통과
- createPayment 삭제(예매 행과 함께 생성), deleteLock → commitStock 대체

---

## 알려진 한계 / 기술 부채 (이번 브랜치에서 처리하지 않음)

- **연장 중 lock 소실**: 연장 권한은 확보했지만 lock이 이미 없어 400을 받은 예매는 `_ext` job이 실행될 때까지(최대 약 5분) PENDING으로 남는다. 재고는 그동안 유지되며, 그 사이 결제하면 정상 확정된다 (리뷰 3번)
- **트랜잭션 위치**: `transitionFromPending`의 트랜잭션이 repository에 있어 CLAUDE.md의 "Service에서 트랜잭션을 관리한다" 규칙과 다르다. service에서 `$transaction`을 열고 repository가 `tx`를 받는 구조로 옮기는 리팩토링이 필요하다 (리뷰 4번)
- 동시성 반복 테스트의 "양쪽 결과 1회 이상" 단언과 AC25(d)는 타이밍에 의존한다. 메모리 경합이 심한 환경에서 실패할 수 있다 (리뷰 5번, 3회 연속 실행에서는 안정적)
