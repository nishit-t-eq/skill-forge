import { z } from 'zod';

/**
 * Flashcards (spec 2026-12-18-content-studio-part3-design section 4, ADR-017).
 * Self-checked cards with Leitner boxes. Everything here is pure, so the server and the tests share it.
 */

/** Stable key of a card or a step: made on the web with `crypto.randomUUID()`, checked here. */
export const itemKeySchema = z.string().regex(/^[a-z0-9-]{8,40}$/, 'Use 8 to 40 lowercase letters, digits or hyphens');

export const FLASHCARD_LIMITS = {
  front: 500,
  back: 1000,
  hint: 300,
  maxCards: 200,
  minPerSession: 5,
  maxPerSession: 50,
  defaultPerSession: 10,
  minMastery: 50,
  maxMastery: 100,
  defaultMastery: 80,
} as const;

/** Image kinds a card may show. */
export const FLASHCARD_IMAGE_KINDS = ['PNG', 'JPEG', 'WEBP'] as const;

export const flashcardCardSchema = z.object({
  key: itemKeySchema,
  /** Empty text is allowed in a draft; publishing is blocked until both sides are filled. */
  front: z.string().trim().max(FLASHCARD_LIMITS.front),
  back: z.string().trim().max(FLASHCARD_LIMITS.back),
  hint: z.string().trim().max(FLASHCARD_LIMITS.hint).nullable().default(null),
  imageAssetId: z.string().uuid().nullable().default(null),
});
export type FlashcardCard = z.infer<typeof flashcardCardSchema>;

export const flashcardDeckSchema = z.object({
  cards: z
    .array(flashcardCardSchema)
    .max(FLASHCARD_LIMITS.maxCards)
    .refine((cards) => new Set(cards.map((c) => c.key)).size === cards.length, 'Each card needs its own key'),
  cardsPerSession: z
    .number()
    .int()
    .min(FLASHCARD_LIMITS.minPerSession)
    .max(FLASHCARD_LIMITS.maxPerSession)
    .default(FLASHCARD_LIMITS.defaultPerSession),
  masteryPct: z
    .number()
    .int()
    .min(FLASHCARD_LIMITS.minMastery)
    .max(FLASHCARD_LIMITS.maxMastery)
    .default(FLASHCARD_LIMITS.defaultMastery),
});
export type FlashcardDeck = z.infer<typeof flashcardDeckSchema>;

export const emptyDeck = (): FlashcardDeck => ({
  cards: [],
  cardsPerSession: FLASHCARD_LIMITS.defaultPerSession,
  masteryPct: FLASHCARD_LIMITS.defaultMastery,
});

// ---------------------------------------------------------------------------
// Leitner rules

export const LEITNER_MAX_BOX = 5;
/** "Knew it" this many times in a row makes a card learned (P3-1). */
export const LEARNED_STREAK = 2;

export type FlashcardAnswer = 'KNEW' | 'NOT_YET';

/** What the server stores per enrollment and card (`flashcard_progress`). */
export interface FlashcardState {
  cardKey: string;
  box: number;
  streak: number;
  learned: boolean;
  timesAnswered: number;
  timesKnown: number;
  lastAnswer: FlashcardAnswer | null;
  /** ISO time. */
  lastAnsweredAt: string | null;
}

export const newCardState = (cardKey: string): FlashcardState => ({
  cardKey,
  box: 1,
  streak: 0,
  learned: false,
  timesAnswered: 0,
  timesKnown: 0,
  lastAnswer: null,
  lastAnsweredAt: null,
});

/**
 * Knew it: up one box (at most 5), streak plus one. Not yet: back to box 1, streak 0.
 * A card is learned while its streak is at least 2, so a later "Not yet" makes it not learned again.
 */
export function applyAnswer(state: FlashcardState, answer: FlashcardAnswer, at: Date): FlashcardState {
  const knew = answer === 'KNEW';
  const streak = knew ? state.streak + 1 : 0;
  return {
    cardKey: state.cardKey,
    box: knew ? Math.min(LEITNER_MAX_BOX, state.box + 1) : 1,
    streak,
    learned: streak >= LEARNED_STREAK,
    timesAnswered: state.timesAnswered + 1,
    timesKnown: state.timesKnown + (knew ? 1 : 0),
    lastAnswer: answer,
    lastAnsweredAt: at.toISOString(),
  };
}

/**
 * Chooses the cards of a session, in the order they are shown (spec 4.2):
 * cards not yet learned first, lowest box first, then longest ago (never answered counts as longest ago),
 * then deck order. Learned cards fill the remaining places only when nothing else is left, longest ago first.
 */
export function pickSession(deckKeys: readonly string[], states: ReadonlyMap<string, FlashcardState>, count: number): string[] {
  const rows = deckKeys.map((key, index) => ({ key, index, s: states.get(key) ?? newCardState(key) }));
  const since = (s: FlashcardState) => (s.lastAnsweredAt ? Date.parse(s.lastAnsweredAt) : Number.NEGATIVE_INFINITY);
  const byAge = (a: (typeof rows)[number], b: (typeof rows)[number]) => since(a.s) - since(b.s) || a.index - b.index;
  const open = rows.filter((r) => !r.s.learned).sort((a, b) => a.s.box - b.s.box || byAge(a, b));
  const learned = rows.filter((r) => r.s.learned).sort(byAge);
  return [...open, ...learned].slice(0, Math.max(0, count)).map((r) => r.key);
}

export interface DeckSummary {
  total: number;
  learned: number;
  /** Cards that must be learned to pass: mastery share of the deck, rounded up, at least 1. */
  needed: number;
  mastered: boolean;
}

export function deckSummary(total: number, learned: number, masteryPct: number): DeckSummary {
  const needed = total === 0 ? 0 : Math.max(1, Math.ceil((total * masteryPct) / 100));
  return { total, learned, needed, mastered: total > 0 && learned >= needed };
}

/** Share of the cards part done, 0 to 100. */
export const deckPercent = (s: DeckSummary) => (s.needed === 0 ? 0 : Math.min(100, Math.floor((s.learned / s.needed) * 100)));

// ---------------------------------------------------------------------------
// Paste many: one card per line, front and back separated by a tab, optional hint in a third column.

export interface PastedCards {
  cards: { front: string; back: string; hint: string | null }[];
  skipped: { line: number; reason: string }[];
}

export function parsePastedCards(text: string): PastedCards {
  const out: PastedCards = { cards: [], skipped: [] };
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    if (raw.trim() === '') return;
    const cols = raw.split('\t').map((c) => c.trim());
    if (cols.length < 2) return void out.skipped.push({ line, reason: 'No tab between front and back' });
    const [front = '', back = '', hint = ''] = cols;
    if (!front) return void out.skipped.push({ line, reason: 'Front is empty' });
    if (!back) return void out.skipped.push({ line, reason: 'Back is empty' });
    if (front.length > FLASHCARD_LIMITS.front)
      return void out.skipped.push({ line, reason: `Front is longer than ${FLASHCARD_LIMITS.front} characters` });
    if (back.length > FLASHCARD_LIMITS.back)
      return void out.skipped.push({ line, reason: `Back is longer than ${FLASHCARD_LIMITS.back} characters` });
    if (hint.length > FLASHCARD_LIMITS.hint)
      return void out.skipped.push({ line, reason: `Hint is longer than ${FLASHCARD_LIMITS.hint} characters` });
    out.cards.push({ front, back, hint: hint || null });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Learner requests and responses

export const flashcardAnswerSchema = z.object({
  cardKey: itemKeySchema,
  answer: z.enum(['KNEW', 'NOT_YET']),
});
export type FlashcardAnswerInput = z.infer<typeof flashcardAnswerSchema>;

export interface LearnerFlashcard {
  key: string;
  front: string;
  back: string;
  hint: string | null;
  imageAssetId: string | null;
}

export interface LearnerFlashcardSummary extends DeckSummary {
  cardsPerSession: number;
  masteryPct: number;
  /** Null when a session can start; otherwise what is left to do first, in plain words. */
  lockedReason: string | null;
}

export interface FlashcardSessionResponse {
  cards: LearnerFlashcard[];
  summary: LearnerFlashcardSummary;
}

export interface FlashcardAnswerResult {
  card: Pick<FlashcardState, 'cardKey' | 'box' | 'streak' | 'learned'>;
  summary: LearnerFlashcardSummary;
  status: string;
  progressPct: number;
  /** True when this answer passed the course. */
  completed: boolean;
}
