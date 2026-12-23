import { protectedReason, type PasswordStatus, type RoleCode, type TemporaryPasswordResult, type UserListItem } from '@skillforge/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Copy, KeyRound, LockOpen } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Drawer';
import { Pill } from '@/components/ui/Pill';
import { toast } from '@/components/ui/Toast';
import { api, ApiError } from '@/lib/apiClient';
import { useAuthStore } from '@/lib/authStore';

const STATUS_TEXT: Record<PasswordStatus, string> = {
  NONE: 'Google only',
  TEMPORARY: 'Temporary, not yet changed',
  EXPIRED: 'Temporary, expired',
  SET: 'Password set',
  LOCKED: 'Locked',
};

export function PasswordStatusCell({ status }: { status?: PasswordStatus }) {
  if (!status) return <span className="text-fg-muted">—</span>;
  if (status === 'LOCKED') return <Pill tone="review">{STATUS_TEXT.LOCKED}</Pill>;
  return <span className="text-fg-secondary">{STATUS_TEXT[status]}</span>;
}

const errorMessage = (e: unknown) => (e instanceof ApiError && e.message ? e.message : 'Something went wrong. Please try again.');

/** Set a temporary password or unlock an account (ADR-015). The password is shown once and never stored here. */
export function PasswordActions({ user }: { user: Pick<UserListItem, 'id' | 'fullName' | 'email' | 'passwordStatus'> & { roles?: readonly RoleCode[] } }) {
  const me = useAuthStore((s) => s.user);
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [issued, setIssued] = useState<TemporaryPasswordResult | null>(null);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['users'] });
    void queryClient.invalidateQueries({ queryKey: ['people'] });
  };

  const setTemporary = useMutation({
    mutationFn: () => api.post<TemporaryPasswordResult>(`/users/${user.id}/temporary-password`),
    onSuccess: (result) => {
      setConfirming(false);
      setIssued(result);
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const unlock = useMutation({
    mutationFn: () => api.post<void>(`/users/${user.id}/unlock`),
    onSuccess: () => {
      toast.success(`${user.fullName} can sign in again.`);
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (!user.passwordStatus || user.id === me?.id) return null;
  // The same rule as the API and the People screen: an L&D Admin cannot reset or unlock a Super Admin,
  // another L&D Admin or an Auditor.
  const locked = user.roles && me ? protectedReason(user.roles, me.permissions) : null;
  if (locked) return <span className="text-xs text-fg-muted">{locked}</span>;

  const copy = async () => {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.temporaryPassword);
      toast.success('Temporary password copied.');
    } catch {
      toast.error('Could not copy. Select the password and copy it by hand.');
    }
  };
  const closeIssued = () => setIssued(null);

  return (
    <>
      {user.passwordStatus === 'LOCKED' && (
        <Button size="sm" onClick={() => unlock.mutate()} disabled={unlock.isPending} aria-label={`Unlock sign-in for ${user.fullName}`}>
          <LockOpen size={14} aria-hidden="true" /> Unlock
        </Button>
      )}
      <Button size="sm" onClick={() => setConfirming(true)} aria-label={`Set a temporary password for ${user.fullName}`}>
        <KeyRound size={14} aria-hidden="true" /> Temporary password
      </Button>

      <Drawer
        open={confirming}
        onClose={() => setConfirming(false)}
        title="Set a temporary password"
        description={`For ${user.fullName} (${user.email}).`}
        footer={
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirming(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => setTemporary.mutate()} disabled={setTemporary.isPending}>
              {setTemporary.isPending ? 'Creating…' : 'Create temporary password'}
            </Button>
          </div>
        }
      >
        <ul className="list-disc space-y-1 pl-5 text-sm text-fg-secondary">
          <li>Any password they have now stops working, and they are signed out everywhere.</li>
          <li>The temporary password works for 72 hours. At sign-in they must choose their own.</li>
          <li>You will see it once. Give it to them in person or by phone, not by email.</li>
          <li>This is recorded in the audit log; the password itself is not.</li>
        </ul>
      </Drawer>

      <Drawer
        open={issued !== null}
        onClose={closeIssued}
        title="Temporary password created"
        description={`For ${user.fullName}. It is shown only now.`}
        footer={
          <div className="flex justify-end">
            <Button variant="primary" onClick={closeIssued}>
              Done
            </Button>
          </div>
        }
      >
        {issued && (
          <div className="space-y-3">
            <p className="select-all rounded-md border border-border-strong bg-surface-subtle p-3 text-center font-mono text-lg text-fg">
              {issued.temporaryPassword}
            </p>
            <Button onClick={() => void copy()}>
              <Copy size={14} aria-hidden="true" /> Copy
            </Button>
            <p className="text-sm text-fg-secondary">
              Valid until {new Date(issued.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.
            </p>
          </div>
        )}
      </Drawer>
    </>
  );
}
