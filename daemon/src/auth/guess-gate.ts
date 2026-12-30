// How fast passwords can be tried (DRY-130).
//
// The login route used to cap how many checks ran AT ONCE and delay the answer
// to a wrong one. Neither bounds the RATE: the slot was free again before the
// delay started, so guesses sent side by side ran at the speed of scrypt.
//
// Here a check needs a TURN. Turns refill on a clock, so the number of
// passwords checked in any T is at most `burst + T / intervalMs`, however many
// requests are sent and however soon their senders give up.
//
// Whoever is waiting is served ROUND-ROBIN BY LANE, one turn per lane per
// round. A lane is a source address (or, on a gate of its own, an account whose
// browser has signed in before), so somebody flooding from one address costs a
// person at another about one interval rather than the whole queue. Never a
// lockout: nothing is remembered about a lane once it has nobody waiting.
import * as net from "node:net";

export interface Turn {
  /** Nothing was guessed (the right password, or no check at all): give it back. */
  refund(): void;
}

export interface GateOptions {
  /** How many turns can be saved up. */
  burst: number;
  /** One turn comes back this often. */
  intervalMs: number;
  /** The longest a request is held before it is told to try again. */
  maxWaitMs: number;
}

/** Requests one lane may have waiting, and lanes that may be waiting at all. */
const MAX_PER_LANE = 4;
const MAX_LANES = 64;

type Waiter = (turn: Turn | null) => void;

export class GuessGate {
  private tokens: number;
  private refilledAt = performance.now();
  /** Iterates in the order the lanes are served: a served lane is re-appended. */
  private readonly lanes = new Map<string, Waiter[]>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly options: GateOptions) {
    this.tokens = options.burst;
  }

  /**
   * Wait for a turn. Null means no: the lane or the gate is full, the wait ran
   * out, or `gone` fired (the caller hung up, so nothing is spent on it).
   */
  enter(lane: string, gone: AbortSignal): Promise<Turn | null> {
    const queue = this.lanes.get(lane);
    if (gone.aborted || (queue ? queue.length >= MAX_PER_LANE : this.lanes.size >= MAX_LANES)) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const settle: Waiter = (turn) => {
        clearTimeout(expiry);
        gone.removeEventListener("abort", leave);
        resolve(turn);
      };
      const leave = (): void => {
        const waiting = this.lanes.get(lane);
        const at = waiting?.indexOf(settle) ?? -1;
        if (at < 0) return;
        waiting!.splice(at, 1);
        if (waiting!.length === 0) this.lanes.delete(lane);
        settle(null);
      };
      const expiry = setTimeout(leave, this.options.maxWaitMs);
      gone.addEventListener("abort", leave);
      if (queue) queue.push(settle);
      else this.lanes.set(lane, [settle]);
      this.pump();
    });
  }

  private pump(): void {
    const { burst, intervalMs } = this.options;
    const now = performance.now();
    this.tokens = Math.min(burst, this.tokens + (now - this.refilledAt) / intervalMs);
    this.refilledAt = now;
    while (this.tokens >= 1) {
      const next = this.lanes.entries().next().value;
      if (!next) break;
      const [lane, queue] = next;
      const settle = queue.shift()!;
      this.lanes.delete(lane);
      if (queue.length > 0) this.lanes.set(lane, queue);
      this.tokens -= 1;
      settle(this.turn());
    }
    if (this.lanes.size > 0 && !this.timer) {
      this.timer = setTimeout(
        () => {
          this.timer = undefined;
          this.pump();
        },
        Math.ceil((1 - this.tokens) * intervalMs),
      );
    }
  }

  private turn(): Turn {
    let spent = true;
    return {
      refund: () => {
        if (!spent) return;
        spent = false;
        this.tokens = Math.min(this.options.burst, this.tokens + 1);
        this.pump();
      },
    };
  }
}

/**
 * The lane a source address waits in. An IPv6 host usually holds a whole /64 and
 * can pick a new address per request, so those share one. Not unique-local
 * (fc00::/7): a tailnet's devices are all in one /64 there.
 *
 * Only ever the socket's own address. A forwarding header is whatever the
 * sender typed.
 */
export function laneOf(address: string | undefined): string {
  const bare = (address ?? "").replace(/%.*$/, "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  if (!net.isIPv6(bare) || /^f[cd]/i.test(bare)) return bare;
  const [head, tail] = bare.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(":") : [];
    groups.push(...Array(Math.max(0, 8 - groups.length - rest.length)).fill("0"), ...rest);
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}
