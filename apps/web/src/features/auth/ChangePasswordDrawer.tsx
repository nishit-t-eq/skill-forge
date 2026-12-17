import { useMutation } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Drawer';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { useAuthStore } from '@/lib/authStore';
import { changeOwnPassword } from './authApi';
import { NewPasswordFields, newPasswordReady } from './NewPasswordFields';

/** Change one's own password. Other signed-in devices are signed out (ADR-015). */
export function ChangePasswordDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const user = useAuthStore((s) => s.user);
  const setSession = useAuthStore((s) => s.setSession);
  const [current, setCurrent] = useState('');
  const [value, setValue] = useState({ password: '', confirm: '' });
  const currentId = useId();
  const formId = useId();

  const close = () => {
    setCurrent('');
    setValue({ password: '', confirm: '' });
    change.reset();
    onClose();
  };
  const change = useMutation({
    mutationFn: () => changeOwnPassword(current, value.password),
    onSuccess: (session) => {
      setSession(session.accessToken, session.user);
      toast.success('Password changed. Other devices have been signed out.');
      close();
    },
  });
  const ready = current.length > 0 && newPasswordReady(value, user?.email);
  const error =
    change.error instanceof ApiError ? change.error.message : change.error ? 'Could not change your password. Please try again.' : null;

  return (
    <Drawer
      open={open}
      onClose={close}
      title="Change password"
      description="For signing in when Google is unavailable. Your other signed-in devices will be signed out."
      footer={
        <div className="flex justify-end gap-2">
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" disabled={!ready || change.isPending}>
            {change.isPending ? 'Saving…' : 'Change password'}
          </Button>
        </div>
      }
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) change.mutate();
        }}
      >
        <div>
          <label htmlFor={currentId} className="mb-1 block text-sm font-medium text-fg">
            Current password
          </label>
          <input
            id={currentId}
            type="password"
            autoComplete="current-password"
            required
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            className="h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg"
          />
        </div>
        <NewPasswordFields value={value} onChange={setValue} email={user?.email} />
        {error && (
          <p role="alert" className="text-sm text-pill-review-fg">
            {error}
          </p>
        )}
      </form>
    </Drawer>
  );
}
