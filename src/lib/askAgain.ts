/**
 * The signer is asked for each locked record once. After a decline the app
 * stops asking, so background loads don't nag. A tap on "Try again" or "Retry"
 * is the cook wanting to be asked again: it passes one of these to decrypt().
 */
export interface AskAgain {
  /** Declines before the tap. Any later one ends it. */
  readonly declinesBefore: number;
  /** Records it has already asked about: each is asked for once per tap. */
  readonly asked: Set<string>;
}

/**
 * Did the signer say the cook turned the request down? Signers word it in their
 * own ways, so this matches the common ones.
 */
export function isDecline(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return /reject|denied|cancel|refused|declined|abort|dismissed/.test(msg);
}

/** Turned down, or left until the signer gave up waiting. */
export const isUnapproved = (error: unknown): boolean =>
  isDecline(error) ||
  /timed out waiting for approval/i.test(error instanceof Error ? error.message : String(error));

/** Every time the cook has declined to unlock something. Only ever goes up. */
let declines = 0;

export const noteDecline = (): void => void declines++;

/** Make one of these when the cook taps, not when the load starts. */
export const askAgain = (): AskAgain => ({ declinesBefore: declines, asked: new Set() });

/** The cook has declined something since the tap, so it asks for nothing more. */
export const isOver = (tap: AskAgain): boolean => declines !== tap.declinesBefore;
