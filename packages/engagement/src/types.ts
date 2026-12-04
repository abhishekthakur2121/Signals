export type EventType = 'open' | 'click';

export type EngagementClass = 'likely_human' | 'known_automated' | 'uncertain' | 'unknown' | 'machine_open';

/** A raw tracking event as stored. Nothing here is trusted beyond "this request arrived". */
export interface TrackedEvent {
  id: string;
  messageId: string;
  type: EventType;
  linkId: string | null;
  occurredAt: Date;
  ip: string | null;
  userAgent: string | null;
  httpMethod: string;
  acceptLanguage: string | null;
  asn: number | null;
  asnOrg: string | null;
  /**
   * Result of the browser check on the click landing page (tracking service). Absent or null when
   * no check was served (opens, HEAD requests, links sent before the check existed).
   */
  browserCheck?: BrowserCheck | null;
}

export interface BrowserCheck {
  /** The landing page with the check was returned for this request. */
  served: boolean;
  /** The page's script ran and reported back (link scanners that only fetch never do). */
  passed: boolean;
  /** The browser declared itself automated (navigator.webdriver), e.g. a headless scanner. */
  automationFlag: boolean;
}

/** Everything else known about the message at classification time. */
export interface MessageContext {
  /** When the receiving server accepted the message; null if unknown. */
  acceptedAt: Date | null;
  /** All tracked events for the same message, including the one being classified. */
  events: readonly TrackedEvent[];
  /** Link ids that are invisible honeypots in this message. */
  honeypotLinkIds: ReadonlySet<string>;
  /** First human reply time, if any. */
  replyAt: Date | null;
  /**
   * Number of *other* messages that received a click from the same IP within ±60 s of this event.
   * A shared corporate gateway scanning many recipients' mail shows up here.
   */
  sameIpOtherMessagesNearby: number;
}

export interface Reason {
  rule: string;
  /** Contribution to the human-likelihood score; null for rules that only explain. */
  weight: number | null;
  detail: string;
}

export interface Classification {
  class: EngagementClass;
  /**
   * Confidence in the assigned class (0–1). For likely_human it is the human score; for
   * known_automated it is 1 - human score; null when there is not enough data (unknown).
   */
  confidence: number | null;
  /** Human-likelihood score after all rules, 0–1. */
  humanScore: number | null;
  reasons: Reason[];
  rulesetVersion: number;
}

export interface Rule {
  id: string;
  appliesTo: readonly EventType[];
  evaluate(event: TrackedEvent, ctx: MessageContext): Reason | null;
  /** If this rule fires, the event is automated regardless of the score (e.g. honeypot clicked). */
  decisive?: boolean;
  /** Positive evidence that is hard for an automated client to fake (see Ruleset.requireStrongEvidence). */
  strong?: boolean;
}

export interface Ruleset {
  version: number;
  description: string;
  baseScore: number;
  /** Score at or above which an event counts as likely human (requires positive evidence too). */
  humanThreshold: number;
  /** Score at or below which an event counts as known automated. */
  automatedThreshold: number;
  /** If true, likely_human also needs at least one positive rule marked strong. */
  requireStrongEvidence?: boolean;
  rules: readonly Rule[];
}
