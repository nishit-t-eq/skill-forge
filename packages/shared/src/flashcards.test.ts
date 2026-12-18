import { describe, expect, it } from 'vitest';
import {
  applyAnswer,
  deckPercent,
  deckSummary,
  flashcardDeckSchema,
  newCardState,
  parsePastedCards,
  pickSession,
  type FlashcardState,
} from './flashcards';

const at = (iso: string) => new Date(iso);
const key = (n: number) => `card-000${n}`.padEnd(9, '0');

describe('applyAnswer', () => {
  it('moves a card up one box per "Knew it" and marks it learned after two in a row', () => {
    const one = applyAnswer(newCardState('card-0001'), 'KNEW', at('2026-12-18T10:00:00Z'));
    expect(one).toMatchObject({ box: 2, streak: 1, learned: false, timesAnswered: 1, timesKnown: 1, lastAnswer: 'KNEW' });
    const two = applyAnswer(one, 'KNEW', at('2026-12-18T10:01:00Z'));
    expect(two).toMatchObject({ box: 3, streak: 2, learned: true, timesAnswered: 2, timesKnown: 2 });
    expect(two.lastAnsweredAt).toBe('2026-12-18T10:01:00.000Z');
  });

  it('sends a card back to box 1 on "Not yet" and makes it not learned again', () => {
    let s = newCardState('card-0001');
    for (let i = 0; i < 6; i++) s = applyAnswer(s, 'KNEW', at('2026-12-18T10:00:00Z'));
    expect(s.box).toBe(5);
    s = applyAnswer(s, 'NOT_YET', at('2026-12-18T10:05:00Z'));
    expect(s).toMatchObject({ box: 1, streak: 0, learned: false, timesAnswered: 7, timesKnown: 6, lastAnswer: 'NOT_YET' });
  });
});

describe('pickSession', () => {
  const state = (k: string, over: Partial<FlashcardState>): FlashcardState => ({ ...newCardState(k), ...over });

  it('puts unlearned cards first by box, then longest ago, then deck order; learned cards last', () => {
    const keys = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee'];
    const states = new Map<string, FlashcardState>([
      ['aaaaaaaa', state('aaaaaaaa', { box: 3, lastAnsweredAt: '2026-12-18T09:00:00Z' })],
      ['bbbbbbbb', state('bbbbbbbb', { box: 1, lastAnsweredAt: '2026-12-18T09:30:00Z' })],
      ['cccccccc', state('cccccccc', { box: 4, streak: 2, learned: true, lastAnsweredAt: '2026-12-18T08:00:00Z' })],
      // dddddddd never answered: box 1, longest ago
      ['eeeeeeee', state('eeeeeeee', { box: 1, lastAnsweredAt: '2026-12-18T09:10:00Z' })],
    ]);
    expect(pickSession(keys, states, 10)).toEqual(['dddddddd', 'eeeeeeee', 'bbbbbbbb', 'aaaaaaaa', 'cccccccc']);
    expect(pickSession(keys, states, 2)).toEqual(['dddddddd', 'eeeeeeee']);
  });

  it('keeps deck order for a new deck and returns learned cards when nothing else is left', () => {
    const keys = [key(1), key(2), key(3)];
    expect(pickSession(keys, new Map(), 2)).toEqual([key(1), key(2)]);
    const all = new Map(keys.map((k, i) => [k, state(k, { learned: true, streak: 2, lastAnsweredAt: `2026-12-18T0${3 - i}:00:00Z` })]));
    expect(pickSession(keys, all, 5)).toEqual([key(3), key(2), key(1)]);
  });
});

describe('deckSummary', () => {
  it('rounds the needed cards up and needs at least one', () => {
    expect(deckSummary(20, 15, 80)).toEqual({ total: 20, learned: 15, needed: 16, mastered: false });
    expect(deckSummary(20, 16, 80).mastered).toBe(true);
    expect(deckSummary(3, 0, 50).needed).toBe(2);
    expect(deckSummary(1, 0, 50).needed).toBe(1);
    expect(deckSummary(0, 0, 80)).toEqual({ total: 0, learned: 0, needed: 0, mastered: false });
    expect(deckPercent(deckSummary(20, 8, 80))).toBe(50);
    expect(deckPercent(deckSummary(20, 20, 80))).toBe(100);
  });
});

describe('flashcardDeckSchema', () => {
  it('fills defaults and rejects repeated keys and out-of-range settings', () => {
    const deck = flashcardDeckSchema.parse({ cards: [{ key: 'card-0001', front: 'Q', back: 'A' }] });
    expect(deck).toMatchObject({ cardsPerSession: 10, masteryPct: 80, cards: [{ hint: null, imageAssetId: null }] });
    const dup = { key: 'card-0001', front: 'Q', back: 'A' };
    expect(flashcardDeckSchema.safeParse({ cards: [dup, dup] }).success).toBe(false);
    expect(flashcardDeckSchema.safeParse({ cards: [], cardsPerSession: 4 }).success).toBe(false);
    expect(flashcardDeckSchema.safeParse({ cards: [], masteryPct: 101 }).success).toBe(false);
    expect(flashcardDeckSchema.safeParse({ cards: [{ ...dup, key: 'BAD KEY' }] }).success).toBe(false);
    expect(flashcardDeckSchema.safeParse({ cards: [{ ...dup, front: 'x'.repeat(501) }] }).success).toBe(false);
  });
});

describe('parsePastedCards', () => {
  it('reads tab-separated lines and explains each skipped line', () => {
    const text = 'Price objection\tAsk what the price is compared with\n\nno tab here\n\tmissing front\nfront only\t\nTerm\tMeaning\tA hint\r\n';
    const out = parsePastedCards(text);
    expect(out.cards).toEqual([
      { front: 'Price objection', back: 'Ask what the price is compared with', hint: null },
      { front: 'Term', back: 'Meaning', hint: 'A hint' },
    ]);
    expect(out.skipped).toEqual([
      { line: 3, reason: 'No tab between front and back' },
      { line: 4, reason: 'Front is empty' },
      { line: 5, reason: 'Back is empty' },
    ]);
  });

  it('skips lines that are too long', () => {
    const out = parsePastedCards(`${'x'.repeat(501)}\tback`);
    expect(out.cards).toEqual([]);
    expect(out.skipped[0]?.reason).toBe('Front is longer than 500 characters');
  });
});
