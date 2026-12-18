import { API_KEY_SCOPE_LABELS, API_KEY_SCOPES, type ApiKeyItem, type ApiKeyScope, type ApiKeyStatus, type CreatedApiKey } from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Plus, TriangleAlert } from 'lucide-react';
import { useId, useState } from 'react';
import { DangerConfirmModal } from '@/components/DangerConfirmModal';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Drawer } from '@/components/ui/Drawer';
import { Pill, type PillTone } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { integrationKeys, integrationsApi } from './integrationsApi';
import { SecretReveal } from './SecretReveal';

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const timeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';
const fieldClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-2 text-base text-fg';

const STATUS_LABEL: Record<ApiKeyStatus, string> = { ACTIVE: 'Active', EXPIRED: 'Expired', REVOKED: 'Revoked' };
const STATUS_TONE: Record<ApiKeyStatus, PillTone> = { ACTIVE: 'dedicated', EXPIRED: 'neutral', REVOKED: 'review' };

const message = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);

function CreateKeyDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ids = { name: useId(), expires: useId(), scopes: useId() };
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ApiKeyScope[]>([]);
  const [expiresOn, setExpiresOn] = useState('');
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: integrationsApi.createApiKey,
    onSuccess: (r) => {
      setCreated(r);
      setError(null);
      void queryClient.invalidateQueries({ queryKey: integrationKeys.apiKeys });
    },
    onError: (err) => setError(message(err, 'Could not create the key. Please try again.')),
  });
  const close = () => {
    setName('');
    setScopes([]);
    setExpiresOn('');
    setCreated(null);
    setError(null);
    onClose();
  };
  const toggle = (s: ApiKeyScope) => setScopes((cur) => (cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s]));
  const canSave = name.trim().length > 0 && scopes.length > 0 && !create.isPending;

  return (
    <Drawer
      open={open}
      onClose={close}
      title={created ? 'API key created' : 'Create API key'}
      description={created ? undefined : 'For another company system, such as the resource or attendance system.'}
      footer={
        created ? (
          <div className="flex justify-end">
            <Button variant="primary" onClick={close}>
              Done
            </Button>
          </div>
        ) : (
          <div className="flex justify-end gap-2">
            <Button onClick={close}>Cancel</Button>
            <Button variant="primary" type="submit" form="create-api-key" disabled={!canSave}>
              {create.isPending ? 'Creating…' : 'Create key'}
            </Button>
          </div>
        )
      }
    >
      {created ? (
        <div className="space-y-3">
          <SecretReveal
            label={`API key for ${created.key.name}`}
            value={created.token}
            help="Copy it now and give it to the team that runs the other system. SkillForge will not show it again. If it is lost, create a new key and revoke this one."
          />
          <p className="text-sm text-fg-secondary">
            The other system sends it in the Authorization header: <code className="font-mono">Bearer sfk_…</code>. The integration guide in the docs explains the details.
          </p>
        </div>
      ) : (
        <form
          id="create-api-key"
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSave) create.mutate({ name: name.trim(), scopes, expiresOn: expiresOn || null });
          }}
        >
          <div className="space-y-1">
            <label htmlFor={ids.name} className="text-sm font-medium text-fg">
              Name
            </label>
            <input id={ids.name} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="Resource system" className={fieldClass} />
          </div>
          <fieldset className="space-y-2" aria-describedby={ids.scopes}>
            <legend className="text-sm font-medium text-fg">What the key may do</legend>
            <p id={ids.scopes} className="text-sm text-fg-secondary">
              A key can do only what you tick here. It cannot sign in or open any page.
            </p>
            {API_KEY_SCOPES.map((s) => (
              <label key={s} className="flex items-start gap-2 text-sm text-fg">
                <input type="checkbox" checked={scopes.includes(s)} onChange={() => toggle(s)} className="mt-0.5 h-4 w-4" />
                <span>{API_KEY_SCOPE_LABELS[s]}</span>
              </label>
            ))}
          </fieldset>
          <div className="space-y-1">
            <label htmlFor={ids.expires} className="text-sm font-medium text-fg">
              Last day the key works (optional)
            </label>
            <input id={ids.expires} type="date" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} className={fieldClass} />
          </div>
          {error && (
            <p role="alert" className="rounded-md bg-pill-review-bg px-3 py-2 text-sm text-pill-review-fg">
              {error}
            </p>
          )}
        </form>
      )}
    </Drawer>
  );
}

/** Super Admin API keys card (ADR-023): create (key shown once), list with last use, revoke. */
export function ApiKeysPanel() {
  const queryClient = useQueryClient();
  const keys = useQuery({ queryKey: integrationKeys.apiKeys, queryFn: ({ signal }) => integrationsApi.apiKeys(signal) });
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<ApiKeyItem | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const revoke = useMutation({
    mutationFn: (id: string) => integrationsApi.revokeApiKey(id),
    onSuccess: (k) => {
      toast.success(`Key “${k.name}” revoked. Systems using it are refused from now on.`);
      setRevoking(null);
      void queryClient.invalidateQueries({ queryKey: integrationKeys.apiKeys });
    },
    onError: (err) => setRevokeError(message(err, 'Could not revoke the key. Please try again.')),
  });

  return (
    <Card>
      <section aria-labelledby="api-keys-title" className="space-y-4 p-4 md:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <KeyRound size={18} aria-hidden="true" className="text-brand" />
              <h2 id="api-keys-title" className="text-lg font-semibold text-fg">
                API keys
              </h2>
            </div>
            <p className="mt-1 max-w-2xl text-sm text-fg-secondary">
              Other company systems use an API key to send project allocations and bench time to the Weekly Matrix, or to read a person’s
              training status. Each key does only what you allow.
            </p>
          </div>
          <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
            <Plus size={14} aria-hidden="true" />
            Create API key
          </Button>
        </div>

        {keys.isPending ? (
          <div role="status" aria-label="Loading API keys" className="skeleton h-10" />
        ) : keys.isError ? (
          <StateMessage role="alert" icon={TriangleAlert} title="Could not load the API keys" body="Please try again in a moment." />
        ) : keys.data.keys.length === 0 ? (
          <StateMessage icon={KeyRound} title="No API keys yet" body="Create a key when another company system needs to talk to SkillForge." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <caption className="sr-only">API keys</caption>
              <thead className="border-b border-border-subtle">
                <tr>
                  <th className={headCell}>Name</th>
                  <th className={headCell}>Key</th>
                  <th className={headCell}>May</th>
                  <th className={headCell}>Last used</th>
                  <th className={headCell}>Expires</th>
                  <th className={headCell}>Status</th>
                  <th className={headCell}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {keys.data.keys.map((k) => (
                  <tr key={k.id}>
                    <td className="px-3 py-2 text-sm text-fg">
                      {k.name}
                      <span className="block text-xs text-fg-secondary">
                        Created {dateFmt.format(new Date(k.createdAt))}
                        {k.createdBy ? ` by ${k.createdBy.fullName}` : ''}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-sm text-fg">{k.displayPrefix}</td>
                    <td className="px-3 py-2 text-sm text-fg">
                      <ul className="space-y-0.5">
                        {k.scopes.map((s) => (
                          <li key={s}>{API_KEY_SCOPE_LABELS[s] ?? s}</li>
                        ))}
                      </ul>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-sm text-fg">{k.lastUsedAt ? timeFmt.format(new Date(k.lastUsedAt)) : 'Never'}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-sm text-fg">{k.expiresAt ? dateFmt.format(new Date(k.expiresAt)) : 'No expiry'}</td>
                    <td className="px-3 py-2 text-sm">
                      <Pill tone={STATUS_TONE[k.status]}>{STATUS_LABEL[k.status]}</Pill>
                    </td>
                    <td className="px-3 py-2 text-right text-sm">
                      {k.status !== 'REVOKED' && (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Revoke ${k.name}`}
                          onClick={() => {
                            setRevokeError(null);
                            setRevoking(k);
                          }}
                        >
                          Revoke
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <CreateKeyDrawer open={creating} onClose={() => setCreating(false)} />
      <DangerConfirmModal
        open={revoking !== null}
        title="Revoke API key"
        impact={
          revoking && (
            <p>
              <strong>{revoking.name}</strong> (<span className="font-mono">{revoking.displayPrefix}</span>)
            </p>
          )
        }
        warning="Any system using this key is refused from the next request. This cannot be undone; a new key would be needed."
        confirmLabel="Revoke key"
        pending={revoke.isPending}
        error={revokeError}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        onCancel={() => setRevoking(null)}
      />
    </Card>
  );
}
