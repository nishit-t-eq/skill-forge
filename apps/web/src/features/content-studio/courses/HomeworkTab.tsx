import { ASSET_KIND_LABELS, type AssetItem, type HomeworkConfig } from '@skillforge/shared';
import { FileText, X } from 'lucide-react';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { RubricEditor, writtenFormOf, writtenInputOf, type WrittenForm } from '../written/RubricEditor';

const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';
const MAX_STARTER_FILES = 10;

/** The Homework part of the editor form: the rubric is kept as typed until it is saved. */
export interface HomeworkForm {
  instructions: string;
  starterAssetIds: string[];
  written: WrittenForm;
}

export const homeworkFormOf = (h: HomeworkConfig): HomeworkForm => ({
  instructions: h.instructions,
  starterAssetIds: h.starterAssetIds,
  written: writtenFormOf(h.written),
});

export const homeworkInputOf = (h: HomeworkForm): HomeworkConfig => ({
  instructions: h.instructions,
  starterAssetIds: h.starterAssetIds,
  written: writtenInputOf(h.written),
});

/**
 * Homework tab (spec 7.1): what to do, files to start from, and the rubric a grader uses. Pass mark and
 * attempts are on the Settings tab. Homework has no time limit and is never proctored.
 */
export function HomeworkTab({
  homework,
  library,
  names,
  onChange,
}: {
  homework: HomeworkForm;
  library: AssetItem[];
  names: Map<string, { name: string; kind: string }>;
  onChange: (h: HomeworkForm) => void;
}) {
  const ids = { instructions: useId(), add: useId() };
  const [adding, setAdding] = useState('');
  const set = (patch: Partial<HomeworkForm>) => onChange({ ...homework, ...patch });
  const available = library.filter((a) => !homework.starterAssetIds.includes(a.id));
  return (
    <div className="grid max-w-3xl gap-6">
      <div className="space-y-1">
        <label htmlFor={ids.instructions} className="text-sm font-medium text-fg">
          Instructions
        </label>
        <textarea
          id={ids.instructions}
          rows={8}
          maxLength={20000}
          className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-base text-fg"
          value={homework.instructions}
          onChange={(e) => set({ instructions: e.target.value })}
        />
        <p className="text-xs text-fg-secondary">
          What to do and what to hand in. Employees answer in a text box and can add up to 5 files.
        </p>
      </div>

      <section className="space-y-2">
        <h3 className="text-sm font-medium text-fg">Starter files (optional)</h3>
        {homework.starterAssetIds.length === 0 ? (
          <p className="text-sm text-fg-secondary">No starter files. Add a template or data file employees download to begin.</p>
        ) : (
          <ul aria-label="Starter files" className="divide-y divide-border-subtle rounded-md border border-border-subtle">
            {homework.starterAssetIds.map((id) => {
              const info = names.get(id);
              return (
                <li key={id} className="flex items-center gap-3 px-3 py-2 text-sm">
                  <FileText size={16} className="shrink-0 text-fg-secondary" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-fg">{info?.name ?? 'File'}</span>
                  {info && <span className="text-xs text-fg-secondary">{info.kind}</span>}
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Remove ${info?.name ?? 'file'}`}
                    onClick={() => set({ starterAssetIds: homework.starterAssetIds.filter((x) => x !== id) })}
                  >
                    <X size={14} aria-hidden="true" />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {homework.starterAssetIds.length < MAX_STARTER_FILES && (
          <div className="flex max-w-xl items-end gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <label htmlFor={ids.add} className="text-sm font-medium text-fg">
                Add a file from the library
              </label>
              <select id={ids.add} className={inputClass} value={adding} onChange={(e) => setAdding(e.target.value)}>
                <option value="">Choose a file</option>
                {available.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({ASSET_KIND_LABELS[a.kind]})
                  </option>
                ))}
              </select>
            </div>
            <Button
              disabled={!adding}
              onClick={() => {
                set({ starterAssetIds: [...homework.starterAssetIds, adding] });
                setAdding('');
              }}
            >
              Add
            </Button>
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-medium text-fg">Grading</h3>
        <RubricEditor idPrefix="homework-rubric" value={homework.written} onChange={(written) => set({ written })} />
      </section>
    </div>
  );
}
