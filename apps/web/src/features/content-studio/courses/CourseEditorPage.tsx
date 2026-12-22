import {
  ASSET_KIND_LABELS,
  canIssueCertificate,
  certificateSettingLabel,
  CERTIFICATE_MAX_MONTHS,
  CERTIFICATE_MIN_MONTHS,
  GUIDED_STEP_LABELS,
  isScormType,
  isWrittenModule,
  MODULE_TYPE_LABELS,
  updateCourseDetailsSchema,
  updateDraftSchema,
  type AssetItem,
  type ChangeSummaryEntry,
  type ContentItem,
  type AuthorableModuleType,
  type FlashcardDeck,
  type GuidedConfig,
  type ModuleTypeCode,
  type TestConfig,
  type CourseDetail,
  type PublishProblem,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowLeft, ArrowUp, History, Trash2, TriangleAlert, X } from 'lucide-react';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { cx } from '@/components/ui/cx';
import { Drawer } from '@/components/ui/Drawer';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { api, ApiError } from '@/lib/apiClient';
import { writtenError } from '../written/RubricEditor';
import { CardsTab } from './CardsTab';
import { CourseStatus } from './CoursesPage';
import { ScormPackageTab } from './ScormPackageTab';
import { courseApi, courseKeys } from './courseApi';
import { homeworkFormOf, homeworkInputOf, HomeworkTab, type HomeworkForm } from './HomeworkTab';
import { StepsTab } from './StepsTab';
import { TestTab } from './TestTab';

const inputClass =
  'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';
const dateTimeFmt = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

interface Form {
  title: string;
  category: string;
  description: string;
  skillTags: string;
  estimatedHours: string;
  passingScore: string;
  maxAttempts: string;
  unlimitedAttempts: boolean;
  timeLimitMinutes: string;
  isProctored: boolean;
  items: ContentItem[];
  test: TestConfig | null;
  flashcards: FlashcardDeck | null;
  guided: GuidedConfig | null;
  /** Homework courses only (ADR-025). */
  homework: HomeworkForm | null;
  certificateOn: boolean;
  /** Empty: never expires. */
  certificateMonths: string;
}

const text = (n: number | null) => (n == null ? '' : String(n));
const num = (s: string) => (s.trim() === '' ? null : Number(s));

function fromDetail(c: CourseDetail): Form {
  return {
    title: c.title,
    category: c.category ?? '',
    description: c.description ?? '',
    skillTags: c.skillTags.join(', '),
    estimatedHours: text(c.draft.estimatedHours),
    passingScore: text(c.draft.passingScore),
    maxAttempts: text(c.draft.maxAttempts ?? 3),
    unlimitedAttempts: c.draft.maxAttempts == null,
    timeLimitMinutes: text(c.draft.timeLimitMinutes),
    isProctored: c.draft.isProctored,
    items: c.draft.config.contentItems,
    test: c.draft.config.test ?? null,
    flashcards: c.draft.config.flashcards ?? null,
    guided: c.draft.config.guided ?? null,
    homework: c.draft.config.homework ? homeworkFormOf(c.draft.config.homework) : null,
    certificateOn: !!c.draft.config.certificate?.enabled,
    certificateMonths: text(c.draft.config.certificate?.validMonths ?? null),
  };
}

const detailsOf = (f: Form) => ({
  title: f.title,
  category: f.category.trim() || null,
  description: f.description.trim() || null,
  skillTags: f.skillTags
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean),
});

const draftOf = (f: Form) => ({
  config: {
    contentItems: f.items,
    test: f.test,
    flashcards: f.flashcards,
    guided: f.guided,
    homework: f.homework ? homeworkInputOf(f.homework) : null,
    certificate: f.certificateOn ? { enabled: true, validMonths: num(f.certificateMonths) } : null,
  },
  estimatedHours: num(f.estimatedHours),
  passingScore: num(f.passingScore),
  maxAttempts: f.unlimitedAttempts ? null : num(f.maxAttempts),
  timeLimitMinutes: num(f.timeLimitMinutes),
  isProctored: f.isProctored,
});

type Tab =
  | 'Details'
  | 'Content'
  | 'Package'
  | 'Test'
  | 'Homework'
  | 'Settings'
  | 'Cards'
  | 'Steps'
  | 'Versions';

/** The tabs a course type uses (spec Part 3 section 9): tabs that do not apply are hidden. */
export const tabsFor = (moduleType: ModuleTypeCode): Tab[] =>
  moduleType === 'FLASHCARDS'
    ? ['Details', 'Content', 'Cards', 'Versions']
    : moduleType === 'GUIDED_LEARNING'
      ? ['Details', 'Steps', 'Versions']
      : isScormType(moduleType)
        ? ['Details', 'Package', 'Settings', 'Versions']
        : moduleType === 'HOMEWORK_HELPER'
          ? ['Details', 'Homework', 'Settings', 'Versions']
          : ['Details', 'Content', 'Test', 'Settings', 'Versions'];

function Field({
  label,
  hint,
  children,
  id,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
  id: string;
}) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium text-fg">
        {label}
      </label>
      {children}
      {hint && <p className="text-xs text-fg-secondary">{hint}</p>}
    </div>
  );
}

export function ChangeSummary({ entries }: { entries: ChangeSummaryEntry[] }) {
  if (entries.length === 0)
    return <p className="text-sm text-fg-secondary">No changes recorded.</p>;
  return (
    <ul className="list-disc space-y-0.5 pl-5 text-sm text-fg">
      {entries.map((e, i) => (
        <li key={i}>
          {e.label}
          {e.before !== undefined &&
            e.after !== undefined &&
            `: ${String(e.before ?? 'none')} → ${String(e.after ?? 'none')}`}
          {e.before === undefined && e.after !== undefined && `: ${String(e.after)}`}
          {e.after === undefined && e.before !== undefined && `: ${String(e.before)}`}
        </li>
      ))}
    </ul>
  );
}

/** Course editor (spec 4.5): edits go to the draft; publishing makes a new version. */
export function CourseEditorPage() {
  const { courseId = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>('Details');
  const [form, setForm] = useState<Form | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [problems, setProblems] = useState<PublishProblem[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [viewVersion, setViewVersion] = useState<number | null>(null);
  const [addAsset, setAddAsset] = useState('');
  const ids = {
    title: useId(),
    category: useId(),
    description: useId(),
    tags: useId(),
    hours: useId(),
    pass: useId(),
    attempts: useId(),
    time: useId(),
    add: useId(),
    certificate: useId(),
    certificateMonths: useId(),
  };

  const course = useQuery({
    queryKey: courseKeys.detail(courseId),
    queryFn: ({ signal }) => courseApi.get(courseId, signal),
  });
  const library = useQuery({
    queryKey: ['assets', '', ''],
    queryFn: ({ signal }) => api.get<AssetItem[]>('/assets', undefined, signal),
    enabled: tab === 'Content' || tab === 'Cards' || tab === 'Steps' || tab === 'Homework',
  });
  const versions = useQuery({
    queryKey: courseKeys.versions(courseId),
    queryFn: ({ signal }) => courseApi.versions(courseId, signal),
    enabled: tab === 'Versions',
  });
  const versionDetail = useQuery({
    queryKey: courseKeys.version(courseId, viewVersion ?? 0),
    queryFn: ({ signal }) => courseApi.version(courseId, viewVersion!, signal),
    enabled: viewVersion != null,
  });

  const saved = useMemo(() => (course.data ? fromDetail(course.data) : null), [course.data]);
  useEffect(() => {
    if (saved) setForm(saved);
  }, [saved]);
  const dirty = !!form && !!saved && JSON.stringify(form) !== JSON.stringify(saved);

  const names = useMemo(() => {
    const m = new Map<string, { name: string; kind: string }>();
    for (const a of course.data?.assets ?? [])
      m.set(a.id, { name: a.name, kind: ASSET_KIND_LABELS[a.kind] });
    for (const a of library.data ?? [])
      m.set(a.id, { name: a.name, kind: ASSET_KIND_LABELS[a.kind] });
    return m;
  }, [course.data, library.data]);

  const refresh = (detail: CourseDetail) => {
    queryClient.setQueryData(courseKeys.detail(courseId), detail);
    void queryClient.invalidateQueries({ queryKey: courseKeys.list() });
    void queryClient.invalidateQueries({ queryKey: courseKeys.versions(courseId) });
    void queryClient.invalidateQueries({ queryKey: ['assets'] });
  };
  const showError = (err: unknown) =>
    toast.error(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');

  const save = useMutation({
    mutationFn: async (f: Form) => {
      const details = updateCourseDetailsSchema.parse(detailsOf(f));
      const draft = updateDraftSchema.parse(draftOf(f));
      let detail = course.data!;
      if (JSON.stringify(detailsOf(f)) !== JSON.stringify(detailsOf(saved!)))
        detail = await courseApi.updateDetails(courseId, details);
      if (JSON.stringify(draftOf(f)) !== JSON.stringify(draftOf(saved!)))
        detail = await courseApi.saveDraft(courseId, draft);
      return detail;
    },
    onSuccess: (detail) => {
      refresh(detail);
      setProblems([]);
      toast.success('Changes saved to the draft.');
    },
    onError: showError,
  });
  const discard = useMutation({
    mutationFn: () => courseApi.discard(courseId),
    onSuccess: (detail) => {
      refresh(detail);
      toast.success('Draft is back to the published version.');
    },
    onError: showError,
  });
  const publish = useMutation({
    mutationFn: () => courseApi.publish(courseId),
    onSuccess: (detail) => {
      refresh(detail);
      setProblems([]);
      toast.success(`Published version ${detail.currentVersion?.versionNumber}.`);
    },
    onError: (err) => {
      const list =
        err instanceof ApiError
          ? (err.details?.problems as PublishProblem[] | undefined)
          : undefined;
      if (list) setProblems(list);
      else showError(err);
    },
  });
  const remove = useMutation({
    mutationFn: () => courseApi.remove(courseId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: courseKeys.all });
      toast.success('Course deleted.');
      navigate('..', { relative: 'path' });
    },
    onError: (err) => {
      setConfirmDelete(false);
      showError(err);
    },
  });

  const submitSave = () => {
    if (!form) return;
    const d = updateCourseDetailsSchema.safeParse(detailsOf(form));
    const r = updateDraftSchema.safeParse(draftOf(form));
    if (!d.success)
      return setFormError(
        'Check the details: the title needs at least 3 characters, tags up to 40 characters each.',
      );
    if (!r.success) {
      const issue = r.error.issues[0];
      if (issue && issue.path[0] === 'config' && issue.path[1] === 'certificate')
        return setFormError(
          `Check the certificate: it can be valid for ${CERTIFICATE_MIN_MONTHS} to ${CERTIFICATE_MAX_MONTHS} months, or leave the months empty if it never expires.`,
        );
      if (issue && issue.path[0] === 'config' && issue.path[1] === 'homework') {
        return setFormError(
          issue.path[2] === 'written'
            ? `Check the homework rubric: ${writtenError(issue.path.slice(2), issue.message)}`
            : `Check the homework: ${issue.message}`,
        );
      }
      if (
        issue &&
        issue.path[0] === 'config' &&
        (issue.path[1] === 'flashcards' || issue.path[1] === 'guided')
      ) {
        const n = typeof issue.path[3] === 'number' ? issue.path[3] + 1 : null;
        const what =
          issue.path[1] === 'flashcards'
            ? n
              ? `card ${n}`
              : 'the deck settings'
            : n
              ? `step ${n}`
              : 'the steps';
        return setFormError(`Check ${what}: ${issue.message}.`);
      }
      return setFormError(
        'Check the settings: hours from 0.5 to 200 in steps of 0.5, pass mark from 0 to 100, attempts from 1 to 100, time limit from 1 to 600 minutes.',
      );
    }
    setFormError(null);
    save.mutate(form);
  };

  if (course.isPending || !form)
    return <div role="status" aria-label="Loading course" className="skeleton h-64" />;
  if (course.isError)
    return (
      <StateMessage
        role="alert"
        icon={TriangleAlert}
        title="Could not load this course"
        body="It may have been deleted."
      />
    );
  const c = course.data;
  const set = (change: Partial<Form>) => setForm({ ...form, ...change });
  const setItem = (i: number, change: Partial<ContentItem>) =>
    set({ items: form.items.map((it, j) => (j === i ? { ...it, ...change } : it)) });
  const move = (i: number, by: number) => {
    const items = [...form.items];
    const [it] = items.splice(i, 1);
    items.splice(i + by, 0, it!);
    set({ items });
  };
  const available = (library.data ?? []).filter((a) => !form.items.some((i) => i.assetId === a.id));

  return (
    <div className="space-y-4">
      <Link
        to=".."
        relative="path"
        className="inline-flex items-center gap-1 text-sm text-fg-secondary hover:text-fg"
      >
        <ArrowLeft size={14} aria-hidden="true" /> All courses
      </Link>
      <Card>
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-4 py-3">
          <div>
            <h2 className="text-lg font-semibold text-fg">{c.title}</h2>
            <div className="mt-1 flex items-center gap-2 text-sm text-fg-secondary">
              <span>{MODULE_TYPE_LABELS[c.draft.moduleType]}</span>
              <CourseStatus
                c={{
                  currentVersion: c.currentVersion?.versionNumber ?? null,
                  hasUnpublishedChanges: c.hasUnpublishedChanges,
                }}
              />
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              aria-label="Delete course"
              variant="ghost"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={16} aria-hidden="true" />
            </Button>
            {c.currentVersion && c.hasUnpublishedChanges && !dirty && (
              <Button onClick={() => discard.mutate()} disabled={discard.isPending}>
                Discard draft changes
              </Button>
            )}
            {dirty && <Button onClick={() => setForm(saved)}>Undo edits</Button>}
            <Button
              variant={dirty ? 'primary' : 'secondary'}
              disabled={!dirty || save.isPending}
              onClick={submitSave}
            >
              Save changes
            </Button>
            <Button
              variant={dirty ? 'secondary' : 'primary'}
              disabled={dirty || !c.hasUnpublishedChanges || publish.isPending}
              title={dirty ? 'Save your changes first' : undefined}
              onClick={() => publish.mutate()}
            >
              Publish
            </Button>
          </div>
        </header>

        {(formError || problems.length > 0) && (
          <div
            role="alert"
            className="mx-4 mt-4 rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg"
          >
            {formError ?? (
              <>
                <p className="font-semibold">This course cannot be published yet:</p>
                <ul className="mt-1 list-disc pl-5">
                  {problems.map((p, i) => (
                    <li key={i}>{p.message}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}

        <div
          role="tablist"
          aria-label="Course editor"
          className="flex gap-1 border-b border-border-subtle px-4"
        >
          {tabsFor(c.draft.moduleType).map((t) => (
            <button
              key={t}
              role="tab"
              aria-selected={tab === t}
              type="button"
              onClick={() => setTab(t)}
              className={cx(
                '-mb-px h-10 border-b-2 px-3 text-base font-medium',
                tab === t
                  ? 'border-brand text-fg'
                  : 'border-transparent text-fg-secondary hover:text-fg',
              )}
            >
              {t}
            </button>
          ))}
        </div>

        <div role="tabpanel" aria-label={tab} className="space-y-4 p-4">
          {tab === 'Details' && (
            <div className="grid max-w-2xl gap-4">
              <Field id={ids.title} label="Title">
                <input
                  id={ids.title}
                  className={inputClass}
                  value={form.title}
                  maxLength={200}
                  onChange={(e) => set({ title: e.target.value })}
                />
              </Field>
              <Field id={ids.category} label="Category">
                <input
                  id={ids.category}
                  className={inputClass}
                  value={form.category}
                  maxLength={100}
                  onChange={(e) => set({ category: e.target.value })}
                />
              </Field>
              <Field id={ids.description} label="Description">
                <textarea
                  id={ids.description}
                  rows={4}
                  className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-base text-fg"
                  value={form.description}
                  maxLength={5000}
                  onChange={(e) => set({ description: e.target.value })}
                />
              </Field>
              <Field id={ids.tags} label="Skill tags" hint="Separate tags with commas.">
                <input
                  id={ids.tags}
                  className={inputClass}
                  value={form.skillTags}
                  onChange={(e) => set({ skillTags: e.target.value })}
                />
              </Field>
              <Field
                id={ids.hours}
                label="Estimated hours"
                hint="Used to schedule employees' training time. 0.5 to 200, in steps of 0.5."
              >
                <input
                  id={ids.hours}
                  type="number"
                  min={0.5}
                  max={200}
                  step={0.5}
                  className={`${inputClass} max-w-32`}
                  value={form.estimatedHours}
                  onChange={(e) => set({ estimatedHours: e.target.value })}
                />
              </Field>
              <fieldset className="space-y-2 rounded-md border border-border-subtle p-3">
                <legend className="px-1 text-sm font-medium text-fg">Certificate</legend>
                <label htmlFor={ids.certificate} className="flex items-center gap-2 text-sm text-fg">
                  <input
                    id={ids.certificate}
                    type="checkbox"
                    checked={form.certificateOn}
                    disabled={!canIssueCertificate(course.data!.draft.moduleType)}
                    onChange={(e) => set({ certificateOn: e.target.checked })}
                  />
                  Issue a certificate when passed
                </label>
                {!canIssueCertificate(course.data!.draft.moduleType) ? (
                  <p className="text-xs text-fg-secondary">
                    A Practice Test is for practice only, so it does not give a certificate.
                  </p>
                ) : (
                  form.certificateOn && (
                    <Field
                      id={ids.certificateMonths}
                      label="Valid for (months)"
                      hint={`${CERTIFICATE_MIN_MONTHS} to ${CERTIFICATE_MAX_MONTHS} months. Leave empty if it never expires.`}
                    >
                      <input
                        id={ids.certificateMonths}
                        type="number"
                        min={CERTIFICATE_MIN_MONTHS}
                        max={CERTIFICATE_MAX_MONTHS}
                        step={1}
                        className={`${inputClass} max-w-32`}
                        value={form.certificateMonths}
                        onChange={(e) => set({ certificateMonths: e.target.value })}
                      />
                    </Field>
                  )
                )}
                <p className="text-xs text-fg-secondary">
                  Saved with each published version. Changing it later does not change certificates
                  already issued.
                </p>
              </fieldset>
            </div>
          )}

          {tab === 'Content' && (
            <div className="space-y-4">
              {form.items.length === 0 ? (
                <p className="text-sm text-fg-secondary">
                  No files yet. Add files from the Asset Library.
                </p>
              ) : (
                <ol className="divide-y divide-border-subtle rounded-md border border-border-subtle">
                  {form.items.map((it, i) => {
                    const info = names.get(it.assetId);
                    return (
                      <li key={it.assetId} className="flex flex-wrap items-center gap-3 px-3 py-2">
                        <span className="min-w-48 flex-1 text-sm font-medium text-fg">
                          {info?.name ?? 'File no longer in the library'}
                          {info && (
                            <span className="ml-2 text-xs text-fg-secondary">{info.kind}</span>
                          )}
                        </span>
                        <label className="flex items-center gap-1 text-sm text-fg-secondary">
                          Role
                          <select
                            className="h-8 rounded-md border border-border-strong bg-surface px-2 text-sm text-fg"
                            value={it.role}
                            onChange={(e) =>
                              setItem(i, { role: e.target.value as ContentItem['role'] })
                            }
                          >
                            <option value="PRIMARY">Main</option>
                            <option value="SUPPLEMENTAL">Extra</option>
                          </select>
                        </label>
                        <label className="flex items-center gap-1 text-sm text-fg-secondary">
                          Required %
                          <input
                            type="number"
                            min={0}
                            max={100}
                            className="h-8 w-20 rounded-md border border-border-strong bg-surface px-2 text-sm text-fg"
                            value={it.requiredPct}
                            onChange={(e) => setItem(i, { requiredPct: Number(e.target.value) })}
                          />
                        </label>
                        <div className="flex">
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Move ${info?.name ?? 'file'} up`}
                            disabled={i === 0}
                            onClick={() => move(i, -1)}
                          >
                            <ArrowUp size={14} aria-hidden="true" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Move ${info?.name ?? 'file'} down`}
                            disabled={i === form.items.length - 1}
                            onClick={() => move(i, 1)}
                          >
                            <ArrowDown size={14} aria-hidden="true" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Remove ${info?.name ?? 'file'}`}
                            onClick={() => set({ items: form.items.filter((_, j) => j !== i) })}
                          >
                            <X size={14} aria-hidden="true" />
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}
              <div className="flex max-w-xl items-end gap-2">
                <Field id={ids.add} label="Add a file from the library">
                  <select
                    id={ids.add}
                    className={inputClass}
                    value={addAsset}
                    onChange={(e) => setAddAsset(e.target.value)}
                  >
                    <option value="">
                      {library.isPending ? 'Loading files…' : 'Choose a file'}
                    </option>
                    {available.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} ({ASSET_KIND_LABELS[a.kind]})
                      </option>
                    ))}
                  </select>
                </Field>
                <Button
                  disabled={!addAsset}
                  onClick={() => {
                    set({
                      items: [
                        ...form.items,
                        { assetId: addAsset, role: 'PRIMARY', requiredPct: 100 },
                      ],
                    });
                    setAddAsset('');
                  }}
                >
                  Add
                </Button>
              </div>
              <p className="text-xs text-fg-secondary">
                Main files must be viewed to the required share to finish the course. Extra files
                are optional reading.
              </p>
            </div>
          )}

          {tab === 'Package' && (
            <ScormPackageTab course={course.data} dirty={dirty} onUploaded={refresh} />
          )}

          {tab === 'Test' && (
            <TestTab
              moduleType={course.data.draft.moduleType as AuthorableModuleType}
              test={form.test}
              onChange={(test) => set({ test })}
            />
          )}

          {tab === 'Homework' && form.homework && (
            <HomeworkTab
              homework={form.homework}
              library={library.data ?? []}
              names={names}
              onChange={(homework) => set({ homework })}
            />
          )}

          {tab === 'Cards' && form.flashcards && (
            <CardsTab
              deck={form.flashcards}
              library={library.data ?? []}
              names={names}
              onChange={(flashcards) => set({ flashcards })}
            />
          )}

          {tab === 'Steps' && form.guided && (
            <StepsTab
              guided={form.guided}
              library={library.data ?? []}
              names={names}
              onChange={(guided) => set({ guided })}
            />
          )}

          {tab === 'Settings' && (
            <div className="grid max-w-2xl gap-4">
              <Field
                id={ids.pass}
                label="Pass mark (%)"
                hint={
                  isScormType(course.data.draft.moduleType)
                    ? 'Used when the package reports a score but not whether the learner passed.'
                    : isWrittenModule(course.data.draft.moduleType)
                      ? 'The share of the rubric points an attempt needs to pass, once graded.'
                      : 'The score an attempt needs to pass the test.'
                }
              >
                <input
                  id={ids.pass}
                  type="number"
                  min={0}
                  max={100}
                  className={`${inputClass} max-w-32`}
                  value={form.passingScore}
                  onChange={(e) => set({ passingScore: e.target.value })}
                />
              </Field>
              <div className="space-y-1">
                <label htmlFor={ids.attempts} className="text-sm font-medium text-fg">
                  Allowed attempts
                </label>
                <div className="flex items-center gap-3">
                  <input
                    id={ids.attempts}
                    type="number"
                    min={1}
                    max={100}
                    disabled={form.unlimitedAttempts}
                    className={`${inputClass} max-w-32`}
                    value={form.maxAttempts}
                    onChange={(e) => set({ maxAttempts: e.target.value })}
                  />
                  <label className="flex items-center gap-2 text-sm text-fg">
                    <input
                      type="checkbox"
                      checked={form.unlimitedAttempts}
                      onChange={(e) => set({ unlimitedAttempts: e.target.checked })}
                    />
                    Unlimited
                  </label>
                </div>
                <p className="text-xs text-fg-secondary">
                  Managers and admins can change the limit for one employee later; every change is
                  logged.
                </p>
              </div>
              {!isScormType(course.data.draft.moduleType) &&
                course.data.draft.moduleType !== 'HOMEWORK_HELPER' && (
              <Field
                id={ids.time}
                label="Time limit (minutes)"
                hint="Leave empty for no time limit."
              >
                <input
                  id={ids.time}
                  type="number"
                  min={1}
                  max={600}
                  className={`${inputClass} max-w-32`}
                  value={form.timeLimitMinutes}
                  onChange={(e) => set({ timeLimitMinutes: e.target.value })}
                />
              </Field>
              )}
              {course.data.draft.moduleType !== 'PRACTICE_TEST' &&
                course.data.draft.moduleType !== 'HOMEWORK_HELPER' &&
                !isScormType(course.data.draft.moduleType) && (
                <label className="flex items-start gap-2 text-sm text-fg">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={form.isProctored}
                    onChange={(e) => set({ isProctored: e.target.checked })}
                  />
                  <span>
                    Proctored
                    <span className="block text-xs text-fg-secondary">
                      The test runs in full screen on a desktop or laptop. Leaving the exam, copying and pasting are recorded, and flagged attempts go to the
                      person&apos;s manager for review.
                    </span>
                  </span>
                </label>
              )}
            </div>
          )}

          {tab === 'Versions' &&
            (versions.isPending ? (
              <div role="status" aria-label="Loading versions" className="skeleton h-24" />
            ) : versions.isError ? (
              <StateMessage role="alert" icon={TriangleAlert} title="Could not load versions" />
            ) : versions.data.length === 0 ? (
              <StateMessage
                icon={History}
                title="Not published yet"
                body="Each publish creates a new version. Employees keep the version they started."
              />
            ) : (
              <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
                {versions.data.map((v) => (
                  <li
                    key={v.id}
                    className="flex flex-wrap items-start justify-between gap-3 px-3 py-3"
                  >
                    <div className="space-y-1">
                      <p className="text-base font-semibold text-fg">
                        Version {v.versionNumber}
                        {v.id === c.currentVersion?.id && (
                          <span className="ml-2 text-xs font-medium text-brand">Current</span>
                        )}
                      </p>
                      <p className="text-sm text-fg-secondary">
                        {v.publishedAt ? dateTimeFmt.format(new Date(v.publishedAt)) : '—'}
                        {v.publishedBy && ` by ${v.publishedBy.fullName}`} · {v.estimatedHours} h
                      </p>
                      <ChangeSummary entries={v.changeSummary} />
                    </div>
                    <Button size="sm" onClick={() => setViewVersion(v.versionNumber)}>
                      View
                    </Button>
                  </li>
                ))}
              </ul>
            ))}
        </div>
      </Card>

      <Drawer
        open={viewVersion != null}
        onClose={() => setViewVersion(null)}
        title={`Version ${viewVersion ?? ''}`}
        description="Read only. Published versions never change."
      >
        {versionDetail.isPending ? (
          <div role="status" aria-label="Loading version" className="skeleton h-32" />
        ) : versionDetail.isError ? (
          <StateMessage role="alert" icon={TriangleAlert} title="Could not load this version" />
        ) : (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
            <dt className="text-fg-secondary">Estimated hours</dt>
            <dd className="text-fg">{versionDetail.data.estimatedHours}</dd>
            {versionDetail.data.config.flashcards && (
              <>
                <dt className="text-fg-secondary">Cards</dt>
                <dd className="text-fg">
                  {versionDetail.data.config.flashcards.cards.length},{' '}
                  {versionDetail.data.config.flashcards.cardsPerSession} per session,{' '}
                  {versionDetail.data.config.flashcards.masteryPct}% to learn
                </dd>
              </>
            )}
            {versionDetail.data.config.guided && (
              <>
                <dt className="text-fg-secondary">Steps</dt>
                <dd className="text-fg">
                  <ol className="list-decimal pl-5">
                    {versionDetail.data.config.guided.steps.map((st) => (
                      <li key={st.key}>
                        {st.title} ({GUIDED_STEP_LABELS[st.type]})
                      </li>
                    ))}
                  </ol>
                </dd>
              </>
            )}
            <dt className="text-fg-secondary">Certificate</dt>
            <dd className="text-fg">{certificateSettingLabel(versionDetail.data.config.certificate)}</dd>
            {!versionDetail.data.config.flashcards && !versionDetail.data.config.guided && (
              <>
                <dt className="text-fg-secondary">Pass mark</dt>
                <dd className="text-fg">{versionDetail.data.passingScore ?? '—'}</dd>
                <dt className="text-fg-secondary">Allowed attempts</dt>
                <dd className="text-fg">{versionDetail.data.maxAttempts ?? 'Unlimited'}</dd>
                <dt className="text-fg-secondary">Time limit</dt>
                <dd className="text-fg">
                  {versionDetail.data.timeLimitMinutes
                    ? `${versionDetail.data.timeLimitMinutes} minutes`
                    : 'None'}
                </dd>
              </>
            )}
            {versionDetail.data.config.scorm && (
              <>
                <dt className="text-fg-secondary">SCORM package</dt>
                <dd className="text-fg">
                  {versionDetail.data.config.scorm.fileName} (
                  {versionDetail.data.config.scorm.sha256.slice(0, 8)})
                </dd>
              </>
            )}
            <dt className="text-fg-secondary">Files</dt>
            <dd className="text-fg">
              {versionDetail.data.config.contentItems.length === 0
                ? 'None'
                : versionDetail.data.config.contentItems.map((it) => {
                    const a = versionDetail.data.assets.find((x) => x.id === it.assetId);
                    return (
                      <p key={it.assetId}>
                        {a?.name ?? 'Deleted file'} ({it.role === 'PRIMARY' ? 'Main' : 'Extra'},{' '}
                        {it.requiredPct}% required)
                      </p>
                    );
                  })}
            </dd>
          </dl>
        )}
      </Drawer>

      <Drawer
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete ${c.title}?`}
        description="The course disappears from Content Studio and from bundles. Published versions stay in the records."
        footer={
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirmDelete(false)}>Keep it</Button>
            <Button variant="primary" disabled={remove.isPending} onClick={() => remove.mutate()}>
              Delete
            </Button>
          </div>
        }
      >
        <p className="text-base text-fg">
          {c.activeAssignments > 0
            ? `It is part of ${c.activeAssignments} active assignment${c.activeAssignments === 1 ? '' : 's'}, so it cannot be deleted now.`
            : 'No active assignment uses it.'}
        </p>
      </Drawer>
    </div>
  );
}
