import {
  ASSET_KIND_LABELS,
  FLASHCARD_IMAGE_KINDS,
  FLASHCARD_LIMITS,
  parsePastedCards,
  type AssetItem,
  type FlashcardCard,
  type FlashcardDeck,
} from '@skillforge/shared';
import { ArrowDown, ArrowUp, ClipboardPaste, Plus, X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { Button } from '@/components/ui/Button';

const inputClass =
  'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';
const areaClass =
  'w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-base text-fg';

/** A new stable key for a card or a step (ADR-017). */
export const newKey = () => crypto.randomUUID();

/**
 * Cards tab of the course editor for Flashcards (spec Part 3 section 4.1): the deck settings, the cards
 * in order, and "Paste many" for lines copied from a spreadsheet.
 */
export function CardsTab({
  deck,
  library,
  names,
  onChange,
}: {
  deck: FlashcardDeck;
  library: AssetItem[];
  names: Map<string, { name: string; kind: string }>;
  onChange: (deck: FlashcardDeck) => void;
}) {
  const ids = { perSession: useId(), mastery: useId(), paste: useId() };
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState('');
  const preview = useMemo(() => parsePastedCards(pasted), [pasted]);
  const images = library.filter((a) =>
    (FLASHCARD_IMAGE_KINDS as readonly string[]).includes(a.kind),
  );
  const room = FLASHCARD_LIMITS.maxCards - deck.cards.length;

  const setCards = (cards: FlashcardCard[]) => onChange({ ...deck, cards });
  const setCard = (i: number, change: Partial<FlashcardCard>) =>
    setCards(deck.cards.map((c, j) => (j === i ? { ...c, ...change } : c)));
  const move = (i: number, by: number) => {
    const cards = [...deck.cards];
    const [c] = cards.splice(i, 1);
    cards.splice(i + by, 0, c!);
    setCards(cards);
  };
  const addPasted = () => {
    const add = preview.cards
      .slice(0, room)
      .map((c) => ({ key: newKey(), ...c, imageAssetId: null }));
    setCards([...deck.cards, ...add]);
    setPasted('');
    setPasting(false);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-4">
        <div className="space-y-1">
          <label htmlFor={ids.perSession} className="text-sm font-medium text-fg">
            Cards per session
          </label>
          <input
            id={ids.perSession}
            type="number"
            min={FLASHCARD_LIMITS.minPerSession}
            max={FLASHCARD_LIMITS.maxPerSession}
            className={`${inputClass} max-w-32`}
            value={deck.cardsPerSession}
            onChange={(e) => onChange({ ...deck, cardsPerSession: Number(e.target.value) })}
          />
          <p className="text-xs text-fg-secondary">5 to 50.</p>
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.mastery} className="text-sm font-medium text-fg">
            Mastery (%)
          </label>
          <input
            id={ids.mastery}
            type="number"
            min={FLASHCARD_LIMITS.minMastery}
            max={FLASHCARD_LIMITS.maxMastery}
            className={`${inputClass} max-w-32`}
            value={deck.masteryPct}
            onChange={(e) => onChange({ ...deck, masteryPct: Number(e.target.value) })}
          />
          <p className="text-xs text-fg-secondary">Share of cards to learn to pass, 50 to 100.</p>
        </div>
      </div>
      <p className="text-sm text-fg-secondary">
        {deck.cards.length} of {FLASHCARD_LIMITS.maxCards} cards. A card is learned after two “Knew
        it” answers in a row.
      </p>

      {deck.cards.length === 0 ? (
        <p className="text-sm text-fg-secondary">
          No cards yet. Add one, or paste many from a spreadsheet.
        </p>
      ) : (
        <ol className="space-y-3">
          {deck.cards.map((c, i) => {
            const n = i + 1;
            return (
              <li key={c.key} className="rounded-md border border-border-subtle p-3">
                <fieldset className="space-y-2">
                  <legend className="flex w-full items-center justify-between text-sm font-semibold text-fg">
                    <span>Card {n}</span>
                    <span className="flex">
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Move card ${n} up`}
                        disabled={i === 0}
                        onClick={() => move(i, -1)}
                      >
                        <ArrowUp size={14} aria-hidden="true" />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Move card ${n} down`}
                        disabled={i === deck.cards.length - 1}
                        onClick={() => move(i, 1)}
                      >
                        <ArrowDown size={14} aria-hidden="true" />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Remove card ${n}`}
                        onClick={() => setCards(deck.cards.filter((_, j) => j !== i))}
                      >
                        <X size={14} aria-hidden="true" />
                      </Button>
                    </span>
                  </legend>
                  <div className="grid gap-2 md:grid-cols-2">
                    <label className="space-y-1 text-sm text-fg-secondary">
                      Front
                      <textarea
                        rows={2}
                        className={areaClass}
                        maxLength={FLASHCARD_LIMITS.front}
                        value={c.front}
                        onChange={(e) => setCard(i, { front: e.target.value })}
                      />
                    </label>
                    <label className="space-y-1 text-sm text-fg-secondary">
                      Back
                      <textarea
                        rows={2}
                        className={areaClass}
                        maxLength={FLASHCARD_LIMITS.back}
                        value={c.back}
                        onChange={(e) => setCard(i, { back: e.target.value })}
                      />
                    </label>
                    <label className="space-y-1 text-sm text-fg-secondary">
                      Hint (optional)
                      <input
                        className={inputClass}
                        maxLength={FLASHCARD_LIMITS.hint}
                        value={c.hint ?? ''}
                        onChange={(e) =>
                          setCard(i, { hint: e.target.value === '' ? null : e.target.value })
                        }
                      />
                    </label>
                    <label className="space-y-1 text-sm text-fg-secondary">
                      Picture (optional)
                      <select
                        className={inputClass}
                        value={c.imageAssetId ?? ''}
                        onChange={(e) => setCard(i, { imageAssetId: e.target.value || null })}
                      >
                        <option value="">No picture</option>
                        {c.imageAssetId && !images.some((a) => a.id === c.imageAssetId) && (
                          <option value={c.imageAssetId}>
                            {names.get(c.imageAssetId)?.name ?? 'File no longer in the library'}
                          </option>
                        )}
                        {images.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name} ({ASSET_KIND_LABELS[a.kind]})
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                </fieldset>
              </li>
            );
          })}
        </ol>
      )}

      <div className="flex flex-wrap gap-2">
        <Button
          disabled={room <= 0}
          onClick={() =>
            setCards([
              ...deck.cards,
              { key: newKey(), front: '', back: '', hint: null, imageAssetId: null },
            ])
          }
        >
          <Plus size={16} aria-hidden="true" /> Add card
        </Button>
        <Button disabled={room <= 0} aria-expanded={pasting} onClick={() => setPasting(!pasting)}>
          <ClipboardPaste size={16} aria-hidden="true" /> Paste many
        </Button>
      </div>

      {pasting && (
        <div className="space-y-2 rounded-md border border-border-subtle p-3">
          <label htmlFor={ids.paste} className="text-sm font-medium text-fg">
            One card per line: front, a tab, then back. An optional third column is the hint.
          </label>
          <textarea
            id={ids.paste}
            rows={6}
            className={`${areaClass} font-mono text-sm`}
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            placeholder={'Price objection\tAsk what they compare the price with'}
          />
          {pasted.trim() && (
            <div role="status" className="space-y-1 text-sm">
              <p className="text-fg">
                {preview.cards.length} card{preview.cards.length === 1 ? '' : 's'} ready to add
                {preview.cards.length > room &&
                  ` (only ${room} fit: a course holds ${FLASHCARD_LIMITS.maxCards} cards)`}
                .
              </p>
              {preview.skipped.length > 0 && (
                <ul className="list-disc pl-5 text-fg-secondary">
                  {preview.skipped.map((s) => (
                    <li key={s.line}>
                      Line {s.line} skipped: {s.reason}.
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="flex gap-2">
            <Button variant="primary" disabled={preview.cards.length === 0} onClick={addPasted}>
              Add {Math.min(preview.cards.length, room)} card
              {Math.min(preview.cards.length, room) === 1 ? '' : 's'}
            </Button>
            <Button onClick={() => setPasting(false)}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  );
}
