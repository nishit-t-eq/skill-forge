import {
  WEBHOOK_AUTO_DISABLE_AFTER,
  WEBHOOK_DELIVERY_STATUS_LABELS,
  WEBHOOK_EVENT_LABELS,
  type WebhookDeliveryStatus,
  type WebhookEndpointItem,
  type WebhookEvent,
  type WebhookWithSecret,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Send, TriangleAlert, Webhook } from 'lucide-react';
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

const timeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';
const fieldClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-2 text-base text-fg';
const alertClass = 'rounded-md bg-pill-review-bg px-3 py-2 text-sm text-pill-review-fg';

const DELIVERY_TONE: Record<WebhookDeliveryStatus, PillTone> = { PENDING: 'neutral', RETRYING: 'floating', DELIVERED: 'dedicated', FAILED: 'review' };
const LATER_LABELS: Record<string, string> = {
  'attempt.submitted': 'exam submitted',
  'attempt.flagged': 'exam flagged',
  'user.offboarded': 'person left the company',
};

const message = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);
const eventLabel = (e: string) => WEBHOOK_EVENT_LABELS[e as WebhookEvent] ?? (e === 'webhook.test' ? 'Test event' : e);

function AddEndpointDrawer({ open, onClose, events }: { open: boolean; onClose: () => void; events: { type: WebhookEvent; label: string }[] }) {
  const ids = { name: useId(), url: useId(), urlHelp: useId() };
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [chosen, setChosen] = useState<WebhookEvent[]>([]);
  const [created, setCreated] = useState<WebhookWithSecret | null>(null);
  const [error, setError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: integrationsApi.createWebhook,
    onSuccess: (r) => {
      setCreated(r);
      setError(null);
      void queryClient.invalidateQueries({ queryKey: integrationKeys.webhooks });
    },
    onError: (err) => setError(message(err, 'Could not add the endpoint. Please try again.')),
  });
  const close = () => {
    setName('');
    setUrl('');
    setChosen([]);
    setCreated(null);
    setError(null);
    onClose();
  };
  const toggle = (e: WebhookEvent) => setChosen((cur) => (cur.includes(e) ? cur.filter((x) => x !== e) : [...cur, e]));
  const canSave = name.trim() !== '' && url.trim() !== '' && chosen.length > 0 && !create.isPending;

  return (
    <Drawer
      open={open}
      onClose={close}
      title={created ? 'Endpoint added' : 'Add webhook endpoint'}
      description={created ? undefined : 'An address in another company system that SkillForge sends events to.'}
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
            <Button variant="primary" type="submit" form="add-webhook" disabled={!canSave}>
              {create.isPending ? 'Checking the address…' : 'Add endpoint'}
            </Button>
          </div>
        )
      }
    >
      {created ? (
        <SecretReveal
          label={`Signing secret for ${created.endpoint.name}`}
          value={created.secret}
          help="Give it to the team that runs the receiving system, so it can check each message came from SkillForge. SkillForge will not show it again. If it is lost, create a new secret."
        />
      ) : (
        <form
          id="add-webhook"
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSave) create.mutate({ name: name.trim(), url: url.trim(), events: chosen });
          }}
        >
          <div className="space-y-1">
            <label htmlFor={ids.name} className="text-sm font-medium text-fg">
              Name
            </label>
            <input id={ids.name} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="HR system" className={fieldClass} />
          </div>
          <div className="space-y-1">
            <label htmlFor={ids.url} className="text-sm font-medium text-fg">
              Address
            </label>
            <input
              id={ids.url}
              type="url"
              value={url}
              maxLength={500}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://hr.skillforge.test/hooks/skillforge"
              aria-describedby={ids.urlHelp}
              className={fieldClass}
            />
            <p id={ids.urlHelp} className="text-sm text-fg-secondary">
              Must start with https://. Addresses inside the company network are refused unless the server administrator allowed them.
            </p>
          </div>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-fg">Events to send</legend>
            {events.map((e) => (
              <label key={e.type} className="flex items-start gap-2 text-sm text-fg">
                <input type="checkbox" checked={chosen.includes(e.type)} onChange={() => toggle(e.type)} className="mt-0.5 h-4 w-4" />
                <span>
                  {e.label} <span className="font-mono text-xs text-fg-secondary">{e.type}</span>
                </span>
              </label>
            ))}
          </fieldset>
          {error && (
            <p role="alert" className={alertClass}>
              {error}
            </p>
          )}
        </form>
      )}
    </Drawer>
  );
}

function DeliveriesDrawer({ endpoint, onClose }: { endpoint: WebhookEndpointItem | null; onClose: () => void }) {
  const list = useQuery({
    queryKey: integrationKeys.deliveries(endpoint?.id ?? ''),
    queryFn: ({ signal }) => integrationsApi.deliveries(endpoint!.id, signal),
    enabled: endpoint !== null,
  });
  return (
    <Drawer open={endpoint !== null} onClose={onClose} size="wide" title={`Deliveries: ${endpoint?.name ?? ''}`} description="The last 50, newest first.">
      {list.isPending ? (
        <div role="status" aria-label="Loading deliveries" className="skeleton h-10" />
      ) : list.isError ? (
        <StateMessage role="alert" icon={TriangleAlert} title="Could not load the deliveries" body="Please try again in a moment." />
      ) : list.data.deliveries.length === 0 ? (
        <StateMessage icon={Webhook} title="Nothing sent yet" body="Deliveries appear here when an event happens or you send a test event." />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <caption className="sr-only">Deliveries to {endpoint?.name}</caption>
            <thead className="border-b border-border-subtle">
              <tr>
                <th className={headCell}>When</th>
                <th className={headCell}>Event</th>
                <th className={headCell}>Status</th>
                <th className={headCell}>Answer</th>
                <th className={headCell}>Tries</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {list.data.deliveries.map((d) => (
                <tr key={d.id}>
                  <td className="whitespace-nowrap px-3 py-2 text-sm text-fg">
                    {timeFmt.format(new Date(d.lastAttemptAt ?? d.createdAt))}
                    <span className="block text-xs text-fg-secondary">Delivery {d.id}</span>
                  </td>
                  <td className="px-3 py-2 text-sm text-fg">{eventLabel(d.eventType)}</td>
                  <td className="px-3 py-2 text-sm">
                    <Pill tone={DELIVERY_TONE[d.status]}>{WEBHOOK_DELIVERY_STATUS_LABELS[d.status]}</Pill>
                    {d.nextRetryAt && <span className="mt-1 block text-xs text-fg-secondary">Next try {timeFmt.format(new Date(d.nextRetryAt))}</span>}
                  </td>
                  <td className="max-w-sm px-3 py-2 text-sm text-fg">
                    {d.statusCode !== null ? <span className="font-mono">{d.statusCode}</span> : null}
                    {d.error && <span className="block break-words text-xs text-fg-secondary">{d.error}</span>}
                    {d.responseExcerpt && <span className="block truncate font-mono text-xs text-fg-secondary" title={d.responseExcerpt}>{d.responseExcerpt}</span>}
                  </td>
                  <td className="px-3 py-2 text-sm text-fg">{d.attempts}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Drawer>
  );
}

type Confirm = { kind: 'delete' | 'rotate'; endpoint: WebhookEndpointItem };

/**
 * Super Admin webhooks card (ADR-023): endpoints with their events, status and last delivery; add (secret
 * shown once), send a test event, deliveries, turn off or on, new secret, delete.
 */
export function WebhooksPanel() {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: integrationKeys.webhooks, queryFn: ({ signal }) => integrationsApi.webhooks(signal) });
  const [adding, setAdding] = useState(false);
  const [viewing, setViewing] = useState<WebhookEndpointItem | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [newSecret, setNewSecret] = useState<WebhookWithSecret | null>(null);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: integrationKeys.webhooks });

  const test = useMutation({
    mutationFn: (e: WebhookEndpointItem) => integrationsApi.testWebhook(e.id),
    onSuccess: (r, e) => {
      if (r.ok) toast.success(`Test event delivered to ${e.name} (answer ${r.statusCode}).`);
      else toast.error(`The test event to ${e.name} failed: ${r.error ?? 'unknown reason'}`);
      refresh();
      void queryClient.invalidateQueries({ queryKey: integrationKeys.deliveries(e.id) });
    },
    onError: (err) => toast.error(message(err, 'Could not send the test event. Please try again.')),
  });
  const setActive = useMutation({
    mutationFn: ({ e, active }: { e: WebhookEndpointItem; active: boolean }) => integrationsApi.updateWebhook(e.id, { active }),
    onSuccess: (r) => {
      toast.success(r.active ? `${r.name} is on again.` : `${r.name} is off. Nothing is sent to it.`);
      refresh();
    },
    onError: (err) => toast.error(message(err, 'Could not change the endpoint. Please try again.')),
  });
  const act = useMutation({
    mutationFn: async (c: Confirm) => (c.kind === 'delete' ? (await integrationsApi.deleteWebhook(c.endpoint.id), null) : integrationsApi.rotateSecret(c.endpoint.id)),
    onSuccess: (r, c) => {
      setConfirm(null);
      if (r) setNewSecret(r);
      else toast.success(`${c.endpoint.name} was deleted.`);
      refresh();
    },
    onError: (err) => setConfirmError(message(err, 'That did not work. Please try again.')),
  });

  return (
    <Card>
      <section aria-labelledby="webhooks-title" className="space-y-4 p-4 md:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Webhook size={18} aria-hidden="true" className="text-brand" />
              <h2 id="webhooks-title" className="text-lg font-semibold text-fg">
                Webhooks
              </h2>
            </div>
            <p className="mt-1 max-w-2xl text-sm text-fg-secondary">
              SkillForge tells other company systems when training is assigned or completed and when a certificate is issued. Each message
              is signed, so the receiver can check it came from SkillForge. A failed message is tried again for about 9 hours.
            </p>
            {list.data && list.data.laterEvents.length > 0 && (
              <p className="mt-1 text-sm text-fg-secondary">Coming later: {list.data.laterEvents.map((e) => LATER_LABELS[e] ?? e).join(', ')}.</p>
            )}
          </div>
          <Button variant="primary" size="sm" disabled={!list.data} onClick={() => setAdding(true)}>
            <Plus size={14} aria-hidden="true" />
            Add endpoint
          </Button>
        </div>

        {list.isPending ? (
          <div role="status" aria-label="Loading webhooks" className="skeleton h-10" />
        ) : list.isError ? (
          <StateMessage role="alert" icon={TriangleAlert} title="Could not load the webhooks" body="Please try again in a moment." />
        ) : list.data.endpoints.length === 0 ? (
          <StateMessage icon={Webhook} title="No endpoints yet" body="Add an endpoint when another company system wants to hear about training and certificates." />
        ) : (
          <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
            {list.data.endpoints.map((e) => (
              <li key={e.id} aria-label={e.name} className="space-y-2 p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-fg">{e.name}</span>
                      {e.active ? <Pill tone="dedicated">On</Pill> : <Pill tone={e.disabledReason ? 'review' : 'neutral'}>Off</Pill>}
                    </div>
                    <p className="break-all font-mono text-sm text-fg-secondary">{e.url}</p>
                    <p className="text-sm text-fg">{e.events.map((ev) => WEBHOOK_EVENT_LABELS[ev]).join(', ')}</p>
                    <p className="text-xs text-fg-secondary">
                      {e.lastDelivery
                        ? `Last delivery: ${WEBHOOK_DELIVERY_STATUS_LABELS[e.lastDelivery.status]}${e.lastDelivery.statusCode !== null ? ` (${e.lastDelivery.statusCode})` : ''}, ${timeFmt.format(new Date(e.lastDelivery.at))}`
                        : 'Nothing sent yet'}
                      {e.consecutiveFailures > 0 && e.active ? ` · ${e.consecutiveFailures} failed tries in a row` : ''}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <Button size="sm" disabled={test.isPending} onClick={() => test.mutate(e)} aria-label={`Send test event to ${e.name}`}>
                      <Send size={14} aria-hidden="true" />
                      Send test event
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setViewing(e)}>
                      Deliveries
                    </Button>
                    <Button size="sm" variant="ghost" disabled={setActive.isPending} onClick={() => setActive.mutate({ e, active: !e.active })}>
                      {e.active ? 'Turn off' : 'Turn on'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setConfirmError(null);
                        setConfirm({ kind: 'rotate', endpoint: e });
                      }}
                    >
                      New secret
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setConfirmError(null);
                        setConfirm({ kind: 'delete', endpoint: e });
                      }}
                    >
                      Delete
                    </Button>
                  </div>
                </div>
                {e.disabledReason === 'TOO_MANY_FAILURES' && (
                  <p role="alert" className={alertClass}>
                    SkillForge turned this endpoint off{e.disabledAt ? ` on ${timeFmt.format(new Date(e.disabledAt))}` : ''} after {WEBHOOK_AUTO_DISABLE_AFTER} failed tries in a
                    row. Fix the receiving system, send a test event, then turn it on.
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {list.data && <AddEndpointDrawer open={adding} onClose={() => setAdding(false)} events={list.data.events} />}
      <DeliveriesDrawer endpoint={viewing} onClose={() => setViewing(null)} />
      <Drawer open={newSecret !== null} onClose={() => setNewSecret(null)} title="New signing secret" footer={<div className="flex justify-end"><Button variant="primary" onClick={() => setNewSecret(null)}>Done</Button></div>}>
        {newSecret && (
          <SecretReveal
            label={`Signing secret for ${newSecret.endpoint.name}`}
            value={newSecret.secret}
            help="The old secret no longer works. Give this one to the team that runs the receiving system. SkillForge will not show it again."
          />
        )}
      </Drawer>
      <DangerConfirmModal
        open={confirm !== null}
        title={confirm?.kind === 'delete' ? 'Delete webhook endpoint' : 'Create a new signing secret'}
        impact={
          confirm && (
            <p>
              <strong>{confirm.endpoint.name}</strong> <span className="break-all font-mono">{confirm.endpoint.url}</span>
            </p>
          )
        }
        warning={
          confirm?.kind === 'delete'
            ? 'Nothing more is sent to this address, including messages still waiting to be tried again. This cannot be undone.'
            : 'The old secret stops working at once. The receiving system rejects messages until it has the new secret.'
        }
        confirmLabel={confirm?.kind === 'delete' ? 'Delete endpoint' : 'Create new secret'}
        pending={act.isPending}
        error={confirmError}
        onConfirm={() => confirm && act.mutate(confirm)}
        onCancel={() => setConfirm(null)}
      />
    </Card>
  );
}
