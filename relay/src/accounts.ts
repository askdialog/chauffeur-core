// What each Google account uses of the relay, so that on one open to everyone nobody takes the
// others' place. Held in memory by the account's identifier (`sub`), never written: no address, and
// nothing at all once the account has left and what it used no longer counts.

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export type AccountLimits = {
  /** Phones registered at once. The daemon approves 16 for a Mac. */
  devices: number;
  /** Pairing codes waiting at once. */
  codes: number;
  /** Connections at once, those that have not said who they are included. A Mac keeps one per phone. */
  connections: number;
  pushesPerMinute: number;
  pushesPerDay: number;
  /** What its phones and Macs may send each other. */
  bytesPerHour: number;
  bytesPerDay: number;
  voicePerMinute: number;
  voicePerDay: number;
};

/** On a relay for its operator's own people, an account is not held to a share. */
export const NO_LIMITS: AccountLimits = {
  devices: Infinity,
  codes: Infinity,
  connections: Infinity,
  pushesPerMinute: Infinity,
  pushesPerDay: Infinity,
  bytesPerHour: Infinity,
  bytesPerDay: Infinity,
  voicePerMinute: Infinity,
  voicePerDay: Infinity,
};

/** On a relay for everyone: well above what a person with several Macs and phones uses. */
export const EVERYONE: AccountLimits = {
  devices: 20,
  codes: 5,
  connections: 40,
  pushesPerMinute: 30,
  pushesPerDay: 1000,
  bytesPerHour: 512 * 1024 * 1024,
  bytesPerDay: 1024 * 1024 * 1024,
  voicePerMinute: 6,
  voicePerDay: 40,
};

/** Counts over a length of time that begins with its first use, and starts again once that is over. */
export class Tally {
  private since = 0;
  private count = 0;
  constructor(private readonly length: number) {}
  get used() {
    if (Date.now() - this.since >= this.length) this.count = 0;
    return this.count;
  }
  add(amount = 1) {
    if (!this.used) this.since = Date.now();
    this.count += amount;
  }
  /** Seconds until it starts again. */
  get startsAgainIn() {
    return Math.max(1, Math.ceil((this.since + this.length - Date.now()) / 1000));
  }
}

export class Account {
  readonly devices = new Set<string>();
  readonly codes = new Set<string>();
  connections = 0;
  readonly bytes = { hour: new Tally(HOUR), day: new Tally(DAY) };
  readonly pushes = { minute: new Tally(MINUTE), day: new Tally(DAY) };
  readonly voice = { minute: new Tally(MINUTE), day: new Tally(DAY) };
  constructor(readonly subject: string) {}

  /** Nothing of it is here, and nothing it used counts any more. */
  get gone() {
    return !this.devices.size && !this.codes.size && !this.connections &&
      [this.bytes, this.pushes, this.voice].every((counted) => !counted.day.used);
  }

  /** For the operator, who can then block it. */
  usage() {
    return {
      account: this.subject,
      devices: this.devices.size,
      codes: this.codes.size,
      connections: this.connections,
      bytesToday: this.bytes.day.used,
      pushesToday: this.pushes.day.used,
      voiceSessionsToday: this.voice.day.used,
    };
  }
}
