const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  PinManager,
  getLockoutDurationMs,
} = require("../dist-electron/PinHelper");

test("6-digit PIN enforces iPhone-style lockout after 5 free attempts and never stores plaintext", async () => {
  let saved = null;
  let now = 1_000_000;
  const pm = new PinManager({
    get: async () => saved,
    set: async (next) => { saved = next; return true; },
    now: () => now,
  });

  // Bad initial PIN rejected
  assert.equal((await pm.setInitialPin("12345")).success, false);
  assert.equal((await pm.setInitialPin("12ab56")).success, false);

  // Set valid PIN
  const setRes = await pm.setInitialPin("246810");
  assert.equal(setRes.success, true);
  assert.ok(saved && saved.salt && saved.hash);
  assert.equal(JSON.stringify(saved).includes("246810"), false);

  // First 5 wrong attempts: no lockout timer
  for (let i = 1; i <= 5; i++) {
    const r = await pm.verifyPin("000000");
    assert.equal(r.success, false);
    assert.equal(r.status.locked, false);
    assert.equal(r.status.remainingSeconds, 0);
    assert.equal(r.status.failedAttempts, i);
  }

  // 6th wrong attempt: 1 minute lockout
  const r6 = await pm.verifyPin("000000");
  assert.equal(r6.success, false);
  assert.equal(r6.status.locked, true);
  assert.equal(r6.status.remainingSeconds, 60);

  // Even correct PIN is rejected while locked out
  const duringLock = await pm.verifyPin("246810");
  assert.equal(duringLock.success, false);
  assert.equal(duringLock.status.locked, true);
  assert.equal(duringLock.status.failedAttempts, 6); // does not escalate while locked

  // Verify progressive lockout schedule (7th..11th+)
  assert.equal(getLockoutDurationMs(7), 5 * 60 * 1000);
  assert.equal(getLockoutDurationMs(8), 15 * 60 * 1000);
  assert.equal(getLockoutDurationMs(9), 60 * 60 * 1000);
  assert.equal(getLockoutDurationMs(10), 3 * 60 * 60 * 1000);
  assert.equal(getLockoutDurationMs(11), 24 * 60 * 60 * 1000);

  // Advance past 60s lockout -> 7th wrong triggers 5m lockout
  now += 61_000;
  const r7 = await pm.verifyPin("111111");
  assert.equal(r7.success, false);
  assert.equal(r7.status.locked, true);
  assert.equal(r7.status.remainingSeconds, 300);

  // Advance past 5m lockout -> correct PIN succeeds, resets counter, and unlocks
  now += 301_000;
  const ok = await pm.verifyPin("246810");
  assert.equal(ok.success, true);
  assert.equal(ok.status.unlocked, true);
  assert.equal(ok.status.failedAttempts, 0);

  // Change PIN requires correct current PIN
  const badChange = await pm.changePin("999999", "135790");
  assert.equal(badChange.success, false);
  const goodChange = await pm.changePin("246810", "135790");
  assert.equal(goodChange.success, true);
  assert.equal((await pm.verifyPin("246810")).success, false);
  assert.equal((await pm.verifyPin("135790")).success, true);

  // Remove PIN requires current PIN
  assert.equal((await pm.removePin("000000")).success, false);
  const removed = await pm.removePin("135790");
  assert.equal(removed.success, true);
  assert.equal(removed.status.hasPin, false);
});
