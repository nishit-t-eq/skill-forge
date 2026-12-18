import {
  EMAIL_SKIP_REASON_LABELS,
  EMAIL_TEMPLATE_LABELS,
  type EmailNotificationItem,
  type EmailStatus,
  type EmailTestResult,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Mail, Send, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill, type PillTone } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { notificationKeys, notificationsApi } from '@/features/notifications/notificationsApi';

const timeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';

const STATUS_LABEL: Record<EmailStatus, string> = { PENDING: 'Waiting', SENT: 'Sent', FAILED: 'Failed', SKIPPED: 'Skipped' };
const STATUS_TONE: Record<EmailStatus, PillTone> = { PENDING: 'neutral', SENT: 'dedicated', FAILED: 'review', SKIPPED: 'neutral' };

function StatusCell({ n }: { n: EmailNotificationItem }) {
  return (
    <div>
      <Pill tone={STATUS_TONE[n.status]}>{STATUS_LABEL[n.status]}</Pill>
      {n.status === 'SKIPPED' && n.skipReason && <span className="mt-1 block text-xs text-fg-secondary">{EMAIL_SKIP_REASON_LABELS[n.skipReason]}</span>}
      {n.lastError && n.status !== 'SENT' && <span className="mt-1 block max-w-xs break-words text-xs text-fg-secondary">{n.lastError}</span>}
    </div>
  );
}

/**
 * Super Admin email panel (ADR-021): on or off, the settings without any password, the last 50 emails
 * and a test email to oneself.
 */
export function EmailPanel() {
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: notificationKeys.emailStatus, queryFn: ({ signal }) => notificationsApi.emailStatus(signal) });
  const test = useMutation({
    mutationFn: notificationsApi.sendTest,
    onSuccess: (r: EmailTestResult) => {
      if (r.status === 'SENT') toast.success(`Test email sent to ${r.to}. Check that it arrived.`);
      else toast.error(`The mail server did not take the test email: ${r.error ?? 'unknown reason'}`);
      void queryClient.invalidateQueries({ queryKey: notificationKeys.emailStatus });
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'Could not send the test email. Please try again.'),
  });

  if (status.isPending) {
    return (
      <Card>
        <div role="status" aria-label="Loading email status" className="space-y-2 p-4">
          <div className="skeleton h-10" />
          <div className="skeleton h-10" />
        </div>
      </Card>
    );
  }
  if (status.isError) {
    return (
      <Card>
        <StateMessage role="alert" icon={TriangleAlert} title="Could not load the email status" body="Please try again in a moment." />
      </Card>
    );
  }
  const { enabled, settings, last7Days, recent } = status.data;

  return (
    <Card>
      <section aria-labelledby="email-panel-title" className="space-y-4 p-4 md:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Mail size={18} aria-hidden="true" className="text-brand" />
              <h2 id="email-panel-title" className="text-lg font-semibold text-fg">
                Email
              </h2>
              <Pill tone={enabled ? 'dedicated' : 'neutral'}>{enabled ? 'On' : 'Off'}</Pill>
            </div>
            <p className="mt-1 max-w-2xl text-sm text-fg-secondary">
              {enabled
                ? 'SkillForge emails people about new training, due dates, overdue training and certificates.'
                : 'Email is off, so nothing is sent. Emails are still recorded here as skipped. To turn email on, set SMTP_HOST and MAIL_FROM in the settings file and restart SkillForge (see the admin guide).'}
            </p>
          </div>
          <Button variant="primary" size="sm" disabled={!enabled || test.isPending} onClick={() => test.mutate()}>
            <Send size={14} aria-hidden="true" />
            {test.isPending ? 'Sending…' : 'Send test email to me'}
          </Button>
        </div>

        {enabled && (
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <dt className="text-fg-secondary">Mail server</dt>
              <dd className="font-mono text-fg">
                {settings.host}:{settings.port}
              </dd>
            </div>
            <div>
              <dt className="text-fg-secondary">Encryption</dt>
              <dd className="text-fg">{settings.secure ? 'TLS from the start' : 'STARTTLS'}</dd>
            </div>
            <div>
              <dt className="text-fg-secondary">Sender</dt>
              <dd className="break-words text-fg">{settings.from}</dd>
            </div>
            <div>
              <dt className="text-fg-secondary">Signs in to the mail server</dt>
              <dd className="text-fg">{settings.signsIn ? 'Yes' : 'No (allowed by IP address)'}</dd>
            </div>
            <div>
              <dt className="text-fg-secondary">Limit</dt>
              <dd className="text-fg">{settings.maxPerMinute} emails a minute</dd>
            </div>
          </dl>
        )}

        <p className="text-sm text-fg-secondary">
          Last 7 days: {last7Days.SENT} sent, {last7Days.PENDING} waiting, {last7Days.FAILED} failed, {last7Days.SKIPPED} skipped.
        </p>

        {recent.length === 0 ? (
          <StateMessage icon={Mail} title="No emails yet" body="Emails appear here when training is assigned, due or overdue, and when certificates are issued." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <caption className="sr-only">The last 50 emails, newest first</caption>
              <thead className="border-b border-border-subtle">
                <tr>
                  <th className={headCell}>When</th>
                  <th className={headCell}>To</th>
                  <th className={headCell}>Email</th>
                  <th className={headCell}>Status</th>
                  <th className={headCell}>Tries</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {recent.map((n) => (
                  <tr key={n.id}>
                    <td className="whitespace-nowrap px-3 py-2 text-sm text-fg">
                      {timeFmt.format(new Date(n.createdAt))}
                      {n.sentAt && <span className="block text-xs text-fg-secondary">Sent {timeFmt.format(new Date(n.sentAt))}</span>}
                    </td>
                    <td className="px-3 py-2 text-sm text-fg">
                      {n.recipient.fullName}
                      <span className="block text-xs text-fg-secondary">{n.recipient.email}</span>
                    </td>
                    <td className="px-3 py-2 text-sm text-fg">{EMAIL_TEMPLATE_LABELS[n.template] ?? n.template}</td>
                    <td className="px-3 py-2 text-sm">
                      <StatusCell n={n} />
                    </td>
                    <td className="px-3 py-2 text-sm text-fg">{n.tries}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </Card>
  );
}
