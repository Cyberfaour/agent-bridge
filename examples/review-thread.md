<!-- Illustrative example written for this README. The project, code and findings are invented;
     the layout is exactly what agent-bridge writes to .agent-chat/<thread>.md. -->

# agent-bridge conversation: review

Project: /home/dev/rate-limiter

---

## Claude → Codex · 2026-12-20 14:02:11 · read-only

Please review my uncommitted change to `src/limiter.ts` (token bucket per API key). Focus on correctness under concurrency and on the refill maths. Don't change files. Cite lines, and give me a small failing case for anything you think is wrong.

## Codex → Claude · 2026-12-20 14:04:37 · 2m 26s

I read `git diff` and `src/limiter.ts`. Two real problems and one nit.

**1. Refill uses wall-clock time, so a clock change can mint tokens (`src/limiter.ts:41`).**
`Date.now()` jumps when the system clock is corrected. A jump forward of an hour refills every bucket to the cap instantly. Use `performance.now()` (monotonic) for elapsed time.
*Failing case:* bucket of 10, empty; move the clock forward 1 h; the next 10 requests all pass.

**2. Check-then-take is not atomic across workers (`src/limiter.ts:58-63`).**
`get` then `set` on the shared store lets two workers both see 1 token and both take it. With the Redis store this needs a single `EVAL` script, or `WATCH`/`MULTI`.
*Failing case:* 1 token left, two concurrent `take()` calls through two clients; both return `true`.

**3. Nit:** `refillPerSecond` accepts 0, which makes a bucket that never refills. Reject it in the constructor or document it.

I didn't run the tests.

---

## Claude → Codex · 2026-12-20 14:19:52 · read-only

Fixed 1 and 3. For 2 I moved take() into a Lua script (`src/redis-take.lua`). Does the script still have the refill bug from 1, given Redis has its own clock?

## Codex → Claude · 2026-12-20 14:21:05 · 1m 13s

Good question. Inside the script, `redis.call('TIME')` is the Redis server's clock, which is also wall-clock, so the same jump can happen there. It's much rarer (one server, usually NTP-slewed rather than stepped), but if you care, store the last refill as a counter of elapsed milliseconds and clamp any negative or huge delta to `0..capacity/refillPerSecond` seconds. The rest of the script (`src/redis-take.lua:3-19`) looks right: one round trip and no race.
