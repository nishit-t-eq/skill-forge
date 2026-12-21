import { AUTHORABLE_MODULE_TYPES, createCourseSchema, MODULE_TYPE_LABELS, type CourseListItem } from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, Plus, TriangleAlert } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Drawer } from '@/components/ui/Drawer';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { ApiError } from '@/lib/apiClient';
import { courseApi, courseKeys } from './courseApi';

const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';

export function CourseStatus({ c }: { c: Pick<CourseListItem, 'currentVersion' | 'hasUnpublishedChanges'> }) {
  if (c.currentVersion == null) return <Pill>Not published</Pill>;
  if (c.hasUnpublishedChanges) return <Pill tone="review">v{c.currentVersion}, changes not published</Pill>;
  return <Pill tone="brand">v{c.currentVersion} published</Pill>;
}

/** Courses tab of Content Studio: every course with its published version and pending changes. */
export function CoursesPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [moduleType, setModuleType] = useState<(typeof AUTHORABLE_MODULE_TYPES)[number]>('ASSET_QUIZ');
  const [category, setCategory] = useState('');
  const [error, setError] = useState<string | null>(null);
  const ids = { title: useId(), type: useId(), category: useId() };

  const list = useQuery({ queryKey: courseKeys.list(), queryFn: ({ signal }) => courseApi.list(signal) });

  const create = useMutation({
    mutationFn: courseApi.create,
    onSuccess: async (course) => {
      await queryClient.invalidateQueries({ queryKey: courseKeys.all });
      setCreating(false);
      navigate(course.id);
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.'),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = createCourseSchema.safeParse({ title, moduleType, category: category.trim() || null });
    if (!parsed.success) {
      setError('Enter a title of at least 3 characters.');
      return;
    }
    setError(null);
    create.mutate(parsed.data);
  };

  return (
    <Card>
      <header className="flex items-center justify-between border-b border-border-subtle px-4 py-3">
        <h2 className="text-lg font-semibold text-fg">Courses</h2>
        <Button
          variant="primary"
          onClick={() => {
            setTitle('');
            setCategory('');
            setError(null);
            setCreating(true);
          }}
        >
          <Plus size={16} aria-hidden="true" /> New course
        </Button>
      </header>
      {list.isPending ? (
        <div role="status" aria-label="Loading courses" className="space-y-2 p-4">
          <div className="skeleton h-10" />
          <div className="skeleton h-10" />
        </div>
      ) : list.isError ? (
        <StateMessage role="alert" icon={TriangleAlert} title="Could not load courses" body="Please try again in a moment." />
      ) : list.data.length === 0 ? (
        <StateMessage icon={BookOpen} title="No courses yet" body="Create a course, add files to it, then publish it." />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-fg-secondary">
              <tr>
                <th className="px-4 py-2 font-medium">Title</th>
                <th className="px-4 py-2 font-medium">Type</th>
                <th className="px-4 py-2 font-medium">Category</th>
                <th className="px-4 py-2 font-medium">Hours</th>
                <th className="px-4 py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {list.data.map((c) => (
                <tr key={c.id}>
                  <td className="px-4 py-2 font-medium">
                    <Link to={c.id} className="text-brand hover:underline">
                      {c.title}
                    </Link>
                  </td>
                  <td className="px-4 py-2 text-fg-secondary">{MODULE_TYPE_LABELS[c.moduleType]}</td>
                  <td className="px-4 py-2 text-fg-secondary">{c.category ?? '—'}</td>
                  <td className="px-4 py-2 text-fg-secondary">{c.estimatedHours ?? '—'}</td>
                  <td className="px-4 py-2">
                    <CourseStatus c={c} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Drawer
        open={creating}
        onClose={() => setCreating(false)}
        title="New course"
        description="Start with a title and type. You add files and settings next."
        footer={
          <div className="flex justify-end gap-2">
            <Button onClick={() => setCreating(false)}>Cancel</Button>
            <Button variant="primary" type="submit" form="new-course" disabled={create.isPending}>
              Create course
            </Button>
          </div>
        }
      >
        <form id="new-course" onSubmit={submit} className="space-y-4">
          <div className="space-y-1">
            <label htmlFor={ids.title} className="text-sm font-medium text-fg">
              Title
            </label>
            <input id={ids.title} className={inputClass} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
          </div>
          <div className="space-y-1">
            <label htmlFor={ids.type} className="text-sm font-medium text-fg">
              Type
            </label>
            <select id={ids.type} className={inputClass} value={moduleType} onChange={(e) => setModuleType(e.target.value as typeof moduleType)}>
              {/* One "SCORM package" choice: the uploaded package decides SCORM 2004 or 1.2. */}
              {AUTHORABLE_MODULE_TYPES.filter((t) => t !== 'SCORM_12').map((t) => (
                <option key={t} value={t}>
                  {t === 'SCORM_2004' ? 'SCORM package (2004 or 1.2)' : MODULE_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
            <p className="text-xs text-fg-secondary">
              {moduleType === 'SCORM_2004'
                ? 'Upload a .zip file exported from an authoring tool after you create the course.'
                : 'The type cannot be changed later.'}
            </p>
          </div>
          <div className="space-y-1">
            <label htmlFor={ids.category} className="text-sm font-medium text-fg">
              Category (optional)
            </label>
            <input id={ids.category} className={inputClass} value={category} onChange={(e) => setCategory(e.target.value)} maxLength={100} />
          </div>
          {error && (
            <p role="alert" className="rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
              {error}
            </p>
          )}
        </form>
      </Drawer>
    </Card>
  );
}

