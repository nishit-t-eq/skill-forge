import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Drawer';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { notificationKeys, notificationsApi } from './notificationsApi';

/** One's own notification choices (ADR-021): "Email me about my training". */
export function NotificationSettingsDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const formId = useId();
  const hintId = useId();
  const settings = useQuery({ queryKey: notificationKeys.mine, queryFn: ({ signal }) => notificationsApi.mine(signal), enabled: open });
  const [emailTraining, setEmailTraining] = useState(true);

  useEffect(() => {
    if (open && settings.data) setEmailTraining(settings.data.emailTraining);
  }, [open, settings.data]);

  const save = useMutation({
    mutationFn: () => notificationsApi.saveMine({ emailTraining }),
    onSuccess: (saved) => {
      queryClient.setQueryData(notificationKeys.mine, saved);
      toast.success(saved.emailTraining ? 'You will get emails about your training.' : 'You will not get emails about your training.');
      close();
    },
  });
  const close = () => {
    save.reset();
    onClose();
  };
  const error = save.error instanceof ApiError ? save.error.message : save.error ? 'Could not save your choice. Please try again.' : null;
  const unchanged = settings.data?.emailTraining === emailTraining;

  return (
    <Drawer
      open={open}
      onClose={close}
      title="Notifications"
      description="Choose which emails SkillForge sends you."
      footer={
        <div className="flex justify-end gap-2">
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" disabled={!settings.data || unchanged || save.isPending}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      }
    >
      {settings.isPending ? (
        <p className="text-sm text-fg-secondary">Loading…</p>
      ) : settings.isError ? (
        <p role="alert" className="text-sm text-pill-review-fg">
          Could not load your settings. Please try again.
        </p>
      ) : (
        <form
          id={formId}
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!unchanged) save.mutate();
          }}
        >
          <label className="flex items-start gap-3 text-sm text-fg">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4"
              checked={emailTraining}
              aria-describedby={hintId}
              onChange={(e) => setEmailTraining(e.target.checked)}
            />
            <span>
              <span className="font-medium">Email me about my training</span>
              <span id={hintId} className="mt-1 block text-fg-secondary">
                New, changed or cancelled training, reminders three days before a due date, overdue training, results after a review
                and new certificates. Managers also get an email when someone in their team is overdue or needs a review, and
                admins when a data purge they started ends.
              </span>
            </span>
          </label>
          {!settings.data.emailEnabled && (
            <p role="status" className="rounded-md bg-surface-subtle p-3 text-sm text-fg-secondary">
              Email is not set up on this server yet, so no emails are sent. Your choice is kept for when it is.
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-pill-review-fg">
              {error}
            </p>
          )}
        </form>
      )}
    </Drawer>
  );
}
