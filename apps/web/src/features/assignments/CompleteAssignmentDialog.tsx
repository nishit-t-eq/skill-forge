import type { AssignmentListItem } from '@skillforge/shared';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { DangerConfirmModal } from '@/components/DangerConfirmModal';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { formatLongDate } from '@/lib/formatters';
import { assignmentsApi } from './assignmentsApi';

export function errorText(err: unknown): string {
  return err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
}

/** The assignment a final action is about, in its confirmation dialog. */
export function Impact({ item }: { item: AssignmentListItem }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      <dt className="text-fg-secondary">Person</dt>
      <dd>{item.person.fullName}</dd>
      <dt className="text-fg-secondary">Bundle</dt>
      <dd>{item.bundle.title}</dd>
      <dt className="text-fg-secondary">Progress</dt>
      <dd>
        {item.progress.passed} of {item.progress.courses} courses passed ({item.progress.pct}%)
      </dd>
      <dt className="text-fg-secondary">Due</dt>
      <dd>{item.dueDate ? formatLongDate(item.dueDate) : 'No due date'}</dd>
    </dl>
  );
}

/** Mark complete by hand (L&D only), used by the Assignments page and the Weekly Matrix. */
export function CompleteAssignmentDialog({ item, onClose, onDone }: { item: AssignmentListItem; onClose: () => void; onDone: () => Promise<unknown> }) {
  const [error, setError] = useState<string | null>(null);
  const complete = useMutation({
    mutationFn: (note: string) => assignmentsApi.complete(item.id, { note }),
    onSuccess: async (res) => {
      await onDone();
      const certs = res.certificatesIssued ?? 0;
      toast.success(
        `Marked complete: ${res.assignment.person.fullName}, ${res.completedCourses ?? 0} course${res.completedCourses === 1 ? '' : 's'} passed by hand${certs ? `, ${certs} certificate${certs === 1 ? '' : 's'} issued` : ''}.`,
      );
      onClose();
    },
    onError: (err) => setError(errorText(err)),
  });
  return (
    <DangerConfirmModal
      open
      title="Mark this assignment complete?"
      impact={<Impact item={item} />}
      warning="Every course not yet passed is marked passed by hand. A certificate is issued only for courses that issue one on completion. This is recorded in the audit log and cannot be undone here."
      confirmLabel="Mark complete"
      reason={{ label: 'Note', minLength: 3, maxLength: 1000, hint: 'Why it is complete, for example training done elsewhere.' }}
      pending={complete.isPending}
      error={error}
      onConfirm={({ reason }) => complete.mutate(reason)}
      onCancel={onClose}
    />
  );
}
