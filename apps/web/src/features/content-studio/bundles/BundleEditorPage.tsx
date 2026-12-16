import { MODULE_TYPE_LABELS, saveBundleSchema, type BundleDetail, type CourseListItem, type SaveBundleInput } from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowLeft, ArrowUp, Trash2, TriangleAlert, X } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Drawer } from '@/components/ui/Drawer';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { api, ApiError } from '@/lib/apiClient';
import { courseApi, courseKeys } from '../courses/courseApi';
import { bundleKeys, hoursText } from './BundlesPage';

const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';
const EMPTY: SaveBundleInput = { title: '', description: null, targetStack: null, items: [] };

const toInput = (b: BundleDetail): SaveBundleInput => ({
  title: b.title,
  description: b.description,
  targetStack: b.targetStack,
  items: b.items.map((i) => ({ courseId: i.courseId, isRequired: i.isRequired })),
});

/** Bundle editor (spec 4.7): published courses in order, each required or optional. */
export function BundleEditorPage() {
  const { bundleId = 'new' } = useParams();
  const isNew = bundleId === 'new';
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<SaveBundleInput>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const ids = { title: useId(), description: useId(), stack: useId(), add: useId() };

  const bundle = useQuery({
    queryKey: bundleKeys.detail(bundleId),
    queryFn: ({ signal }) => api.get<BundleDetail>(`/bundles/${bundleId}`, undefined, signal),
    enabled: !isNew,
  });
  const courses = useQuery({ queryKey: courseKeys.list(), queryFn: ({ signal }) => courseApi.list(signal) });

  useEffect(() => {
    if (bundle.data) setForm(toInput(bundle.data));
  }, [bundle.data]);

  const info = useMemo(() => {
    const m = new Map<string, { title: string; type: string; hours: number | null }>();
    for (const c of courses.data ?? []) m.set(c.id, { title: c.title, type: MODULE_TYPE_LABELS[c.moduleType], hours: c.estimatedHours });
    // Hours of the published version, which is what scheduling uses, win over draft hours.
    for (const i of bundle.data?.items ?? [])
      m.set(i.courseId, { title: i.title, type: i.moduleType ? MODULE_TYPE_LABELS[i.moduleType] : '', hours: i.estimatedHours });
    return m;
  }, [courses.data, bundle.data]);

  const totals = form.items.reduce(
    (t, i) => {
      const h = info.get(i.courseId)?.hours ?? 0;
      return i.isRequired ? { ...t, required: t.required + h } : { ...t, optional: t.optional + h };
    },
    { required: 0, optional: 0 },
  );
  const publishable = (courses.data ?? []).filter((c: CourseListItem) => c.currentVersion != null && !form.items.some((i) => i.courseId === c.id));

  const onSaved = async (saved: BundleDetail) => {
    queryClient.setQueryData(bundleKeys.detail(saved.id), saved);
    await queryClient.invalidateQueries({ queryKey: bundleKeys.all });
    toast.success(`Saved ${saved.title}.`);
    if (isNew) navigate(`../${saved.id}`, { relative: 'path', replace: true });
  };
  const save = useMutation({
    mutationFn: (input: SaveBundleInput) =>
      isNew ? api.post<BundleDetail>('/bundles', input) : api.put<BundleDetail>(`/bundles/${bundleId}`, input),
    onSuccess: onSaved,
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.'),
  });
  const remove = useMutation({
    mutationFn: () => api.delete(`/bundles/${bundleId}`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: bundleKeys.all });
      toast.success('Bundle deleted.');
      navigate('..', { relative: 'path' });
    },
    onError: (err) => {
      setConfirmDelete(false);
      toast.error(err instanceof ApiError ? err.message : 'Could not delete the bundle.');
    },
  });

  const submit = () => {
    const parsed = saveBundleSchema.safeParse({
      ...form,
      description: form.description?.trim() || null,
      targetStack: form.targetStack?.trim() || null,
    });
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      return setError(
        field === 'title'
          ? 'Enter a title of at least 3 characters.'
          : field === 'items'
            ? 'Each course can be in the bundle only once, and a bundle holds up to 50 courses.'
            : 'Check the description and target stack lengths.',
      );
    }
    setError(null);
    save.mutate(parsed.data);
  };

  if (!isNew && bundle.isPending) return <div role="status" aria-label="Loading bundle" className="skeleton h-64" />;
  if (!isNew && bundle.isError) return <StateMessage role="alert" icon={TriangleAlert} title="Could not load this bundle" body="It may have been deleted." />;

  const move = (i: number, by: number) => {
    const items = [...form.items];
    const [it] = items.splice(i, 1);
    items.splice(i + by, 0, it!);
    setForm({ ...form, items });
  };

  return (
    <div className="space-y-4">
      <Link to=".." relative="path" className="inline-flex items-center gap-1 text-sm text-fg-secondary hover:text-fg">
        <ArrowLeft size={14} aria-hidden="true" /> All bundles
      </Link>
      <Card>
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-4 py-3">
          <h2 className="text-lg font-semibold text-fg">{isNew ? 'New bundle' : bundle.data?.title}</h2>
          <div className="flex gap-2">
            {!isNew && (
              <Button variant="ghost" aria-label="Delete bundle" onClick={() => setConfirmDelete(true)}>
                <Trash2 size={16} aria-hidden="true" />
              </Button>
            )}
            <Button variant="primary" disabled={save.isPending} onClick={submit}>
              Save bundle
            </Button>
          </div>
        </header>
        <div className="grid gap-6 p-4 lg:grid-cols-[1fr_320px]">
          <div className="space-y-4">
            {error && (
              <p role="alert" className="rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
                {error}
              </p>
            )}
            <div className="space-y-1">
              <label htmlFor={ids.title} className="text-sm font-medium text-fg">
                Title
              </label>
              <input id={ids.title} className={inputClass} value={form.title} maxLength={200} onChange={(e) => setForm({ ...form, title: e.target.value })} />
              <p className="text-xs text-fg-secondary">By convention the title starts with a code, such as SECURITY-MANDATORY.</p>
            </div>
            <div className="space-y-1">
              <label htmlFor={ids.description} className="text-sm font-medium text-fg">
                Description
              </label>
              <textarea
                id={ids.description}
                rows={3}
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-base text-fg"
                value={form.description ?? ''}
                maxLength={2000}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <label htmlFor={ids.stack} className="text-sm font-medium text-fg">
                Target stack
              </label>
              <input id={ids.stack} className={inputClass} value={form.targetStack ?? ''} maxLength={120} onChange={(e) => setForm({ ...form, targetStack: e.target.value })} />
            </div>

            <h3 className="pt-2 text-base font-semibold text-fg">Courses, in the order employees take them</h3>
            {form.items.length === 0 ? (
              <p className="text-sm text-fg-secondary">No courses yet.</p>
            ) : (
              <ol className="divide-y divide-border-subtle rounded-md border border-border-subtle">
                {form.items.map((it, i) => {
                  const c = info.get(it.courseId);
                  const name = c?.title ?? 'Course';
                  return (
                    <li key={it.courseId} className="flex flex-wrap items-center gap-3 px-3 py-2">
                      <span className="w-6 text-sm text-fg-secondary">{i + 1}.</span>
                      <span className="min-w-40 flex-1 text-sm font-medium text-fg">
                        {name}
                        <span className="ml-2 text-xs text-fg-secondary">
                          {c?.type} · {c?.hours != null ? hoursText(c.hours) : 'no hours set'}
                        </span>
                      </span>
                      <label className="flex items-center gap-2 text-sm text-fg">
                        <input
                          type="checkbox"
                          checked={it.isRequired}
                          onChange={(e) => setForm({ ...form, items: form.items.map((x, j) => (j === i ? { ...x, isRequired: e.target.checked } : x)) })}
                        />
                        Required
                      </label>
                      <div className="flex">
                        <Button size="sm" variant="ghost" aria-label={`Move ${name} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                          <ArrowUp size={14} aria-hidden="true" />
                        </Button>
                        <Button size="sm" variant="ghost" aria-label={`Move ${name} down`} disabled={i === form.items.length - 1} onClick={() => move(i, 1)}>
                          <ArrowDown size={14} aria-hidden="true" />
                        </Button>
                        <Button size="sm" variant="ghost" aria-label={`Remove ${name}`} onClick={() => setForm({ ...form, items: form.items.filter((_, j) => j !== i) })}>
                          <X size={14} aria-hidden="true" />
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
            <div className="flex max-w-xl items-end gap-2">
              <div className="flex-1 space-y-1">
                <label htmlFor={ids.add} className="text-sm font-medium text-fg">
                  Add a published course
                </label>
                <select id={ids.add} className={inputClass} value={adding} onChange={(e) => setAdding(e.target.value)}>
                  <option value="">{courses.isPending ? 'Loading courses…' : 'Choose a course'}</option>
                  {publishable.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title}
                    </option>
                  ))}
                </select>
              </div>
              <Button
                disabled={!adding}
                onClick={() => {
                  setForm({ ...form, items: [...form.items, { courseId: adding, isRequired: true }] });
                  setAdding('');
                }}
              >
                Add
              </Button>
            </div>
          </div>
          <aside className="space-y-2 rounded-md border border-border-subtle p-4 text-sm" aria-label="Bundle totals">
            <p className="flex justify-between">
              <span className="text-fg-secondary">Required hours</span>
              <span className="font-semibold text-fg">{hoursText(totals.required)}</span>
            </p>
            <p className="flex justify-between">
              <span className="text-fg-secondary">Optional hours</span>
              <span className="font-semibold text-fg">{hoursText(totals.optional)}</span>
            </p>
            {!isNew && (
              <p className="flex justify-between">
                <span className="text-fg-secondary">Active assignments</span>
                <span className="font-semibold text-fg">{bundle.data?.activeAssignments ?? 0}</span>
              </p>
            )}
            <p className="pt-2 text-xs text-fg-secondary">
              Required hours decide each employee's finish date when the bundle is assigned. Changing the bundle does not change assignments
              already made.
            </p>
          </aside>
        </div>
      </Card>

      <Drawer
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete ${bundle.data?.title ?? 'bundle'}?`}
        description="Managers will no longer be able to assign it."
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
          {bundle.data && bundle.data.activeAssignments > 0
            ? `It has ${bundle.data.activeAssignments} active assignment${bundle.data.activeAssignments === 1 ? '' : 's'}, so it cannot be deleted now.`
            : 'No active assignment uses it.'}
        </p>
      </Drawer>
    </div>
  );
}
