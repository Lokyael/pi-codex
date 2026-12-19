import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { FileAccountStorageBackend } from "../shared/storage.ts";

export const STATE_FILE = "pi-codex-runtime.json";

type Seat = { owner: string; pid: number; key: string };

// Single machine only. Never reap an idle but live process on a timer.
function liveSeats(raw: string | undefined): Seat[] {
  if (raw === undefined) return [];
  const data = JSON.parse(raw);
  if (data?.version !== 1 || !Array.isArray(data.seats)) throw new Error("Invalid session state");
  return data.seats.filter((seat: Seat) => {
    if (!seat || !Number.isSafeInteger(seat.pid) || seat.pid <= 0 || typeof seat.owner !== "string" ||
        typeof seat.key !== "string" || !/^id:[a-f0-9]{64}$/.test(seat.key)) throw new Error("Invalid session entry");
    if (seat.pid === process.pid) return true;
    try {
      process.kill(seat.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  });
}

/** One owner per open instance, including two independent opens of the same Pi session. */
export class SessionOccupancy {
  private readonly owner = randomUUID();
  private readonly backend: FileAccountStorageBackend;
  private held?: string;

  constructor(agentDir = getAgentDir()) {
    this.backend = new FileAccountStorageBackend(join(agentDir, STATE_FILE), join(agentDir, "pi-codex-state.json"));
  }

  counts(): Map<string, number> | undefined {
    try {
      const counts = new Map<string, number>();
      for (const { key } of liveSeats(this.backend.readSnapshot())) counts.set(key, (counts.get(key) ?? 0) + 1);
      return counts;
    } catch {
      return undefined; // Unknown is not zero. Manual selection remains available.
    }
  }

  watch(onChange: () => void): (() => void) | undefined {
    try {
      return this.backend.watchWrites(onChange);
    } catch {
      return undefined; // The panel can always re-read on open.
    }
  }

  set(key?: string, requireFree = false): boolean {
    if (this.held === key) return true;
    if (key && requireFree) return this.reserveFirstFree([key]) === key;
    return this.change(() => key);
  }

  reserveFirstFree(keys: readonly string[]): string | undefined {
    if (!keys.length) return;
    const reserved = this.change((seats) => {
      const busy = new Set(seats.map((seat) => seat.key));
      return keys.find((key) => !busy.has(key)) ?? false;
    });
    return reserved ? this.held : undefined;
  }

  /** Pick and claim in one transaction. False leaves the old seat untouched; undefined releases it. */
  private change(pick: (others: Seat[]) => string | undefined | false): boolean {
    try {
      const result = this.backend.withLock<string | undefined | false>((raw) => {
        const seats = liveSeats(raw).filter((seat) => seat.owner !== this.owner);
        const key = pick(seats);
        if (key === false) return { result: false };
        if (key) seats.push({ owner: this.owner, pid: process.pid, key });
        return { result: key, next: JSON.stringify({ version: 1, seats }) + "\n" };
      });
      if (result === false) return false;
      this.held = result;
      return true;
    } catch {
      return false;
    }
  }
}
