import crypto from "crypto";

export interface StoredPinState {
  salt: string;
  hash: string;
  failedAttempts: number;
  lockoutUntil: number;
}

export interface PinStatus {
  hasPin: boolean;
  unlocked: boolean;
  unlockExpiresInSeconds: number;
  failedAttempts: number;
  locked: boolean;
  remainingSeconds: number;
  attemptsBeforeLockout: number;
}

export interface PinActionResult {
  success: boolean;
  status: PinStatus;
  error?: string;
}

const FREE_ATTEMPTS = 5;
const UNLOCK_WINDOW_MS = 2 * 60 * 1000; // 2 minutes once unlocked

// iPhone-style progressive lockout delays after the 5th failed attempt.
export function getLockoutDurationMs(failedAttempts: number): number {
  if (failedAttempts <= FREE_ATTEMPTS) return 0;
  const over = failedAttempts - FREE_ATTEMPTS;
  switch (over) {
    case 1:
      return 60 * 1000; // 1 min (6th fail)
    case 2:
      return 5 * 60 * 1000; // 5 min (7th fail)
    case 3:
      return 15 * 60 * 1000; // 15 min (8th fail)
    case 4:
      return 60 * 60 * 1000; // 60 min (9th fail)
    case 5:
      return 3 * 60 * 60 * 1000; // 3 hours (10th fail)
    default:
      return 24 * 60 * 60 * 1000; // 24 hours (11th+ fail)
  }
}

export function isValidSixDigitPin(pin: unknown): pin is string {
  return typeof pin === "string" && /^\d{6}$/.test(pin);
}

function hashPin(pin: string, saltHex: string): string {
  return crypto
    .scryptSync(pin, Buffer.from(saltHex, "hex"), 32)
    .toString("hex");
}

function verifyHash(pin: string, saltHex: string, expectedHashHex: string): boolean {
  try {
    const actual = crypto.scryptSync(pin, Buffer.from(saltHex, "hex"), 32);
    const expected = Buffer.from(expectedHashHex, "hex");
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function formatRemainingTime(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`;
  return `${secs}s`;
}

export interface PinStoreAdapter {
  get: () => Promise<StoredPinState | null | undefined>;
  set: (state: StoredPinState | null) => Promise<boolean>;
  now?: () => number;
}

export class PinManager {
  private unlockUntil = 0;

  constructor(private adapter: PinStoreAdapter) {}

  private now(): number {
    return this.adapter.now ? this.adapter.now() : Date.now();
  }

  private isValidStored(state: any): state is StoredPinState {
    return Boolean(
      state &&
        typeof state === "object" &&
        typeof state.salt === "string" &&
        typeof state.hash === "string" &&
        state.salt.length > 0 &&
        state.hash.length > 0,
    );
  }

  public async getStatus(): Promise<PinStatus> {
    const raw = await this.adapter.get();
    const now = this.now();
    if (!this.isValidStored(raw)) {
      return {
        hasPin: false,
        unlocked: true,
        unlockExpiresInSeconds: 0,
        failedAttempts: 0,
        locked: false,
        remainingSeconds: 0,
        attemptsBeforeLockout: FREE_ATTEMPTS,
      };
    }

    const failedAttempts = Number(raw.failedAttempts) || 0;
    const lockoutUntil = Number(raw.lockoutUntil) || 0;
    const remainingMs = Math.max(0, lockoutUntil - now);
    const locked = remainingMs > 0;
    const unlocked = !locked && now < this.unlockUntil;

    return {
      hasPin: true,
      unlocked,
      unlockExpiresInSeconds: unlocked
        ? Math.ceil((this.unlockUntil - now) / 1000)
        : 0,
      failedAttempts,
      locked,
      remainingSeconds: Math.ceil(remainingMs / 1000),
      attemptsBeforeLockout: Math.max(0, FREE_ATTEMPTS - failedAttempts),
    };
  }

  public lock(): void {
    this.unlockUntil = 0;
  }

  public async isUnlockedForApiKeyChange(): Promise<boolean> {
    const status = await this.getStatus();
    if (!status.hasPin) return true;
    return status.unlocked;
  }

  public async setInitialPin(pin: string): Promise<PinActionResult> {
    const existing = await this.adapter.get();
    if (this.isValidStored(existing)) {
      return {
        success: false,
        status: await this.getStatus(),
        error: "A PIN is already set. Use Change PIN instead.",
      };
    }
    if (!isValidSixDigitPin(pin)) {
      return {
        success: false,
        status: await this.getStatus(),
        error: "PIN must be exactly 6 digits.",
      };
    }
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = hashPin(pin, salt);
    await this.adapter.set({ salt, hash, failedAttempts: 0, lockoutUntil: 0 });
    this.unlockUntil = 0; // Require unlock next time API key is changed
    return { success: true, status: await this.getStatus() };
  }

  public async verifyPin(pin: string): Promise<PinActionResult> {
    const raw = await this.adapter.get();
    if (!this.isValidStored(raw)) {
      return { success: true, status: await this.getStatus() };
    }

    const now = this.now();
    const lockoutUntil = Number(raw.lockoutUntil) || 0;
    if (now < lockoutUntil) {
      const status = await this.getStatus();
      return {
        success: false,
        status,
        error: `Too many failed attempts. Try again in ${formatRemainingTime(status.remainingSeconds)}.`,
      };
    }

    if (!isValidSixDigitPin(pin)) {
      return {
        success: false,
        status: await this.getStatus(),
        error: "PIN must be exactly 6 digits.",
      };
    }

    if (verifyHash(pin, raw.salt, raw.hash)) {
      await this.adapter.set({
        salt: raw.salt,
        hash: raw.hash,
        failedAttempts: 0,
        lockoutUntil: 0,
      });
      this.unlockUntil = now + UNLOCK_WINDOW_MS;
      return { success: true, status: await this.getStatus() };
    }

    const nextAttempts = (Number(raw.failedAttempts) || 0) + 1;
    const delayMs = getLockoutDurationMs(nextAttempts);
    const nextLockoutUntil = delayMs > 0 ? now + delayMs : 0;

    await this.adapter.set({
      salt: raw.salt,
      hash: raw.hash,
      failedAttempts: nextAttempts,
      lockoutUntil: nextLockoutUntil,
    });
    this.unlockUntil = 0;

    const status = await this.getStatus();
    if (delayMs > 0) {
      return {
        success: false,
        status,
        error: `Wrong PIN. Locked for ${formatRemainingTime(status.remainingSeconds)}.`,
      };
    }
    const left = FREE_ATTEMPTS - nextAttempts;
    return {
      success: false,
      status,
      error:
        left === 0
          ? "Wrong PIN. Next wrong attempt will lock for 1m."
          : `Wrong PIN. ${left} attempt${left === 1 ? "" : "s"} left before lockout.`,
    };
  }

  public async changePin(
    currentPin: string,
    newPin: string,
  ): Promise<PinActionResult> {
    if (!isValidSixDigitPin(newPin)) {
      return {
        success: false,
        status: await this.getStatus(),
        error: "New PIN must be exactly 6 digits.",
      };
    }
    const verified = await this.verifyPin(currentPin);
    if (!verified.success) return verified;

    const salt = crypto.randomBytes(16).toString("hex");
    const hash = hashPin(newPin, salt);
    await this.adapter.set({ salt, hash, failedAttempts: 0, lockoutUntil: 0 });
    this.unlockUntil = 0;
    return { success: true, status: await this.getStatus() };
  }

  public async removePin(currentPin: string): Promise<PinActionResult> {
    const verified = await this.verifyPin(currentPin);
    if (!verified.success) return verified;
    await this.adapter.set(null);
    this.unlockUntil = 0;
    return { success: true, status: await this.getStatus() };
  }
}
