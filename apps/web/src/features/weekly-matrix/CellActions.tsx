import type { AssignmentListItem } from '@skillforge/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { useAuthStore } from '@/lib/authStore';
import { formatLongDate } from '@/lib/formatters';
import { useCan } from '@/lib/permissions';
import { ChangeAssignmentDrawer, ReassignDrawer } from '../assignments/AssignmentDrawers';
import { assignmentKeys, assignmentsApi } from '../assignments/assignmentsApi';
import { CompleteAssignmentDialog } from '../assignments/CompleteAssignmentDialog';
import { reviewApi, reviewKeys } from '../reviews/reviewApi';
import { matrixKeys } from './matrixApi';

export interface CellAction {
  kind: 'schedule' | 'reassign' | 'complete';
  item: AssignmentListItem;
}

const linkClass = 'inline-flex h-8 items-center rounded-md border border-border-strong bg-surface px-3 text-sm font-medium text-fg hover:bg-surface-hover';

/**
 * What the viewer may do with a training block (spec 7.4, ADR-035). The server says which actions are allowed
 * (`can`, as on the Assignments page) and checks again when one is used.
 */
export function CellActions({ enrollmentId, employeeId, onAction }: { enrollmentId: string; employeeId: string; onAction: (a: CellAction) => void }) {
  const own = useAuthStore((s) => s.user?.id) === employeeId;
  const canReview = useCan('review:read') && !own;
  const assignment = useQuery({
    queryKey: assignmentKeys.forEnrollment(enrollmentId),
    queryFn: ({ signal }) => assignmentsApi.forEnrollment(enrollmentId, signal),
  });
  const review = useQuery({
    queryKey: reviewKeys.forEnrollment(enrollmentId),
    queryFn: ({ signal }) => reviewApi.forEnrollment(enrollmentId, signal),
    enabled: canReview,
  });
  const item = assignment.data?.items[0];
  const attempt = canReview ? review.data?.items[0] : undefined;
  if (assignment.isError) {
    return (
      <p role="alert" className="text-sm text-pill-review-fg">
        Could not load the actions for this training.
      </p>
    );
  }
  if (!item) return null;
  const any = own || attempt || item.can.change || item.can.reassign || item.can.complete;
  return (
    <section aria-label="Assignment" className="flex flex-col gap-2 rounded-md border border-border p-3">
      <p className="text-sm text-fg">
        {item.bundle.title}
        <span className="block text-xs text-fg-secondary">
          {item.dueDate ? `Due ${formatLongDate(item.dueDate)}` : 'No due date'}
          {item.hoursPerDay != null && ` · ${item.hoursPerDay}h a day`}
        </span>
      </p>
      {any && (
        <div className="flex flex-wrap gap-2">
          {own && (
            <Link to={`/my-learning/${enrollmentId}`} className={linkClass}>
              Open training
            </Link>
          )}
          {attempt && (
            <Link to={`/reviews/${attempt.attemptId}`} className={linkClass}>
              Open review
            </Link>
          )}
          {item.can.change && (
            <Button size="sm" onClick={() => onAction({ kind: 'schedule', item })}>
              Schedule hours
            </Button>
          )}
          {item.can.reassign && (
            <Button size="sm" onClick={() => onAction({ kind: 'reassign', item })}>
              Reassign
            </Button>
          )}
          {item.can.complete && (
            <Button size="sm" onClick={() => onAction({ kind: 'complete', item })}>
              Mark complete
            </Button>
          )}
        </div>
      )}
      {(item.can.change || item.can.reassign) && <p className="text-xs text-fg-secondary">These act on the whole bundle, not on this course alone.</p>}
    </section>
  );
}

/** The Assignments page's own drawers and confirmation, opened from the matrix. */
export function CellActionDialog({ action, onClose, onDone }: { action: CellAction | null; onClose: () => void; onDone: () => void }) {
  const queryClient = useQueryClient();
  const options = useQuery({ queryKey: assignmentKeys.options, queryFn: ({ signal }) => assignmentsApi.options(signal), enabled: action?.kind === 'reassign' });
  if (!action) return null;
  const refresh = async () => {
    await Promise.all([assignmentKeys.all, matrixKeys.all, ['enrollment-attempts']].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    onDone();
  };
  const props = { item: action.item, onClose, onDone: refresh };
  if (action.kind === 'schedule') return <ChangeAssignmentDrawer {...props} heading="Schedule hours" />;
  if (action.kind === 'reassign') return <ReassignDrawer {...props} people={options.data?.people ?? []} />;
  return <CompleteAssignmentDialog {...props} />;
}
