import type { EmailTemplate } from '@skillforge/shared';

/** The dates and hours of an assignment an email can say have changed. */
export interface AssignmentPlan {
  startDate: string | null;
  dueDate: string | null;
  hoursPerDay: number | null;
}

/** What each email shows. Stored in email_notifications.data when the email is queued. */
export interface TemplateData {
  ASSIGNMENT_CREATED: { learnerName: string; bundleTitle: string; courses: string[]; startDate: string | null; dueDate: string | null; assignedByName: string | null };
  /** Several changes in a short time become one email: `before` is from the first, `after` from the last (`lastEventId`). */
  ASSIGNMENT_CHANGED: { learnerName: string; bundleTitle: string; before: AssignmentPlan; after: AssignmentPlan; lastEventId: number };
  ASSIGNMENT_CANCELLED: { learnerName: string; bundleTitle: string; reassigned: boolean };
  DUE_SOON: { learnerName: string; bundleTitle: string; dueDate: string; coursesLeft: string[] };
  OVERDUE: { learnerName: string; bundleTitle: string; dueDate: string; coursesLeft: string[] };
  OVERDUE_MANAGER: { managerName: string; learnerName: string; bundleTitle: string; dueDate: string; coursesLeft: string[] };
  CERTIFICATE_ISSUED: { learnerName: string; courseTitle: string; verificationUrl: string; expiresAt: string | null };
  /** To the person's manager when a proctored attempt goes to the review queue (ADR-024). */
  REVIEW_NEEDED: {
    managerName: string;
    learnerName: string;
    courseTitle: string;
    attemptNumber: number;
    status: 'NEEDS_REVIEW' | 'VOIDED';
    attemptId: string;
    /** Why it is held when the reason is not the integrity checks, e.g. a SCORM pass under the minimum time (ADR-029). */
    reason?: string | null;
  };
  /** To the person's manager when L&D changes a review decision. */
  REVIEW_OVERRIDDEN: {
    managerName: string;
    learnerName: string;
    courseTitle: string;
    attemptNumber: number;
    previousDecision: string;
    newDecision: string;
    decidedByName: string;
    note: string;
    certificateRevoked: boolean;
    attemptId: string;
  };
  /** To the person's manager when written work is handed in (ADR-025). */
  GRADING_NEEDED: { managerName: string; learnerName: string; courseTitle: string; attemptNumber: number; attemptId: string };
  /** To the learner when a review or a grading is decided. Never says why an attempt was reviewed, or that it was voided. */
  REVIEW_DECIDED: { learnerName: string; courseTitle: string; attemptNumber: number; outcome: 'PASSED' | 'NOT_PASSED' | 'TRY_AGAIN' | 'RETURNED'; canTryAgain: boolean; changed: boolean };
  /** To the person who started the purge (ADR-022). */
  PURGE_FINISHED: { name: string; dataClass: string; cutoffDate: string; completed: boolean; deletedRows: number; archiveFileName: string | null };
  /** To every other Super Admin when one signs in without the tracker during an outage (ADR-034). */
  BREAK_GLASS_USED: { name: string; adminName: string; at: string; ownAccount: boolean };
  TEST: { name: string };
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

/** Escapes text for HTML element content and attribute values. */
export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** One line, no control characters (no header injection), at most 150 characters. */
function oneLine(value: string, max = 150): string {
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const dateFmt = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** "Friday, January 8, 2027" for a YYYY-MM-DD date or an ISO time. */
export function formatEmailDate(value: string): string {
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  return Number.isNaN(d.getTime()) ? value : dateFmt.format(d);
}

/** Only http and https links are put in an email; anything else becomes null. */
export function safeLink(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

type Block = { kind: 'p'; text: string } | { kind: 'list'; items: string[] } | { kind: 'link'; label: string; url: string };

const LEARNER_FOOTER =
  'You get these emails because you have training in SkillForge. To stop them, open SkillForge, choose Notifications at the top of the page and turn off "Email me about my training".';
const MANAGER_FOOTER =
  'You get this email because you manage this person in SkillForge. To stop these emails, open SkillForge, choose Notifications at the top of the page and turn off "Email me about my training".';

function build(subject: string, blocks: Block[], footer: string): RenderedEmail {
  const text: string[] = [];
  const html: string[] = [];
  for (const b of blocks) {
    if (b.kind === 'p') {
      text.push(b.text);
      html.push(`<p style="margin:0 0 16px">${escapeHtml(b.text)}</p>`);
    } else if (b.kind === 'list') {
      text.push(b.items.map((i) => `- ${i}`).join('\n'));
      html.push(`<ul style="margin:0 0 16px;padding-left:20px">${b.items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`);
    } else {
      text.push(`${b.label}: ${b.url}`);
      html.push(`<p style="margin:0 0 16px"><a href="${escapeHtml(b.url)}" style="color:#1d4ed8">${escapeHtml(b.label)}</a></p>`);
    }
  }
  text.push(`--\n${footer}`);
  html.push(`<p style="margin:24px 0 0;font-size:12px;color:#6b7280">${escapeHtml(footer)}</p>`);
  return {
    subject: oneLine(subject),
    text: `${text.join('\n\n')}\n`,
    html: `<!DOCTYPE html><html><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#111827;max-width:600px">${html.join('')}</body></html>`,
  };
}

const REVIEW_FOOTER =
  'You get this email because you review exam attempts for this person in SkillForge. To stop these emails, open SkillForge, choose Notifications at the top of the page and turn off "Email me about my training".';

const PURGE_FOOTER =
  'You get this email because you started this data purge in SkillForge. To stop these emails, open SkillForge, choose Notifications at the top of the page and turn off "Email me about my training".';

const SECURITY_FOOTER = 'You get this email because you are a Super Admin in SkillForge. It is a security message, so it cannot be turned off.';

const dateOrNone = (d: string | null) => (d ? formatEmailDate(d) : 'none');
const hoursOrNone = (h: number | null) => (h === null ? 'none' : String(h));

/** What differs between two plans, one line each. Empty when nothing does. */
export function planChanges(before: AssignmentPlan, after: AssignmentPlan): string[] {
  const lines: string[] = [];
  if (before.dueDate !== after.dueDate) lines.push(`Due date: ${dateOrNone(after.dueDate)} (was ${dateOrNone(before.dueDate)})`);
  if (before.startDate !== after.startDate) lines.push(`Start: ${dateOrNone(after.startDate)} (was ${dateOrNone(before.startDate)})`);
  if (before.hoursPerDay !== after.hoursPerDay) lines.push(`Hours per day: ${hoursOrNone(after.hoursPerDay)} (was ${hoursOrNone(before.hoursPerDay)})`);
  return lines;
}

const many = (n: number, one: string, other: string) => (n === 1 ? one : other);

/**
 * Renders an email from its stored data. Every value is escaped in the HTML part. Links are built from
 * the app's address (SERVER_NAME). No images and no tracking.
 */
export function renderEmail<T extends EmailTemplate>(template: T, data: TemplateData[T], appBaseUrl: string): RenderedEmail {
  const base = appBaseUrl.replace(/\/+$/, '');
  const myLearning: Block = { kind: 'link', label: 'Open My Learning', url: `${base}/my-learning` };
  switch (template) {
    case 'ASSIGNMENT_CREATED': {
      const d = data as TemplateData['ASSIGNMENT_CREATED'];
      const blocks: Block[] = [
        { kind: 'p', text: `Hello ${d.learnerName},` },
        { kind: 'p', text: `${d.assignedByName ? `${d.assignedByName} assigned` : 'You have been assigned'} new training to you: ${d.bundleTitle}.` },
      ];
      if (d.courses.length > 0) {
        blocks.push({ kind: 'p', text: `It has ${d.courses.length} ${many(d.courses.length, 'course', 'courses')}:` });
        blocks.push({ kind: 'list', items: d.courses });
      }
      if (d.startDate) blocks.push({ kind: 'p', text: `Start: ${formatEmailDate(d.startDate)}.` });
      blocks.push({ kind: 'p', text: d.dueDate ? `Please finish by ${formatEmailDate(d.dueDate)}.` : 'There is no due date.' });
      blocks.push(myLearning);
      return build(`New training for you: ${d.bundleTitle}`, blocks, LEARNER_FOOTER);
    }
    case 'ASSIGNMENT_CHANGED': {
      const d = data as TemplateData['ASSIGNMENT_CHANGED'];
      return build(
        `Your training has changed: ${d.bundleTitle}`,
        [
          { kind: 'p', text: `Hello ${d.learnerName},` },
          { kind: 'p', text: `The plan for your training ${d.bundleTitle} has changed:` },
          { kind: 'list', items: planChanges(d.before, d.after) },
          myLearning,
        ],
        LEARNER_FOOTER,
      );
    }
    case 'ASSIGNMENT_CANCELLED': {
      const d = data as TemplateData['ASSIGNMENT_CANCELLED'];
      return build(
        `Training cancelled: ${d.bundleTitle}`,
        [
          { kind: 'p', text: `Hello ${d.learnerName},` },
          {
            kind: 'p',
            text: d.reassigned
              ? `Your training ${d.bundleTitle} was given to someone else. You do not need to finish it.`
              : `Your training ${d.bundleTitle} was cancelled. You do not need to finish it.`,
          },
          { kind: 'p', text: 'Courses you already passed and your certificates stay. If you have questions, please ask your manager.' },
          myLearning,
        ],
        LEARNER_FOOTER,
      );
    }
    case 'DUE_SOON': {
      const d = data as TemplateData['DUE_SOON'];
      return build(
        `Reminder: ${d.bundleTitle} is due on ${formatEmailDate(d.dueDate)}`,
        [
          { kind: 'p', text: `Hello ${d.learnerName},` },
          { kind: 'p', text: `Your training ${d.bundleTitle} is due on ${formatEmailDate(d.dueDate)}. Still to finish:` },
          { kind: 'list', items: d.coursesLeft },
          myLearning,
        ],
        LEARNER_FOOTER,
      );
    }
    case 'OVERDUE': {
      const d = data as TemplateData['OVERDUE'];
      return build(
        `Overdue: ${d.bundleTitle} was due on ${formatEmailDate(d.dueDate)}`,
        [
          { kind: 'p', text: `Hello ${d.learnerName},` },
          { kind: 'p', text: `Your training ${d.bundleTitle} was due on ${formatEmailDate(d.dueDate)} and is not finished yet. Still to finish:` },
          { kind: 'list', items: d.coursesLeft },
          { kind: 'p', text: 'Your manager has been told. If you need more time, please talk to them.' },
          myLearning,
        ],
        LEARNER_FOOTER,
      );
    }
    case 'OVERDUE_MANAGER': {
      const d = data as TemplateData['OVERDUE_MANAGER'];
      return build(
        `${d.learnerName}'s training is overdue: ${d.bundleTitle}`,
        [
          { kind: 'p', text: `Hello ${d.managerName},` },
          { kind: 'p', text: `${d.learnerName}'s training ${d.bundleTitle} was due on ${formatEmailDate(d.dueDate)} and is not finished yet. Still to finish:` },
          { kind: 'list', items: d.coursesLeft },
          { kind: 'link', label: 'Open the Weekly Matrix', url: `${base}/matrix` },
        ],
        MANAGER_FOOTER,
      );
    }
    case 'CERTIFICATE_ISSUED': {
      const d = data as TemplateData['CERTIFICATE_ISSUED'];
      const blocks: Block[] = [
        { kind: 'p', text: `Hello ${d.learnerName},` },
        { kind: 'p', text: `Well done! You passed ${d.courseTitle} and your certificate is ready.` },
      ];
      if (d.expiresAt) blocks.push({ kind: 'p', text: `It is valid until ${formatEmailDate(d.expiresAt)}.` });
      const verify = safeLink(d.verificationUrl);
      if (verify) {
        blocks.push({ kind: 'p', text: 'Anyone can check your certificate with this link:' });
        blocks.push({ kind: 'link', label: 'Check the certificate', url: verify });
      }
      blocks.push({ kind: 'p', text: 'You can download it from My Learning.' });
      blocks.push(myLearning);
      return build(`Your certificate: ${d.courseTitle}`, blocks, LEARNER_FOOTER);
    }
    case 'REVIEW_NEEDED': {
      const d = data as TemplateData['REVIEW_NEEDED'];
      const voided = d.status === 'VOIDED';
      return build(
        `Attempt needs your review: ${d.learnerName}, ${d.courseTitle}`,
        [
          { kind: 'p', text: `Hello ${d.managerName},` },
          {
            kind: 'p',
            text: d.reason
              ? `${d.learnerName}'s attempt ${d.attemptNumber} at ${d.courseTitle} was held for a check (${d.reason}). The result is on hold until you decide.`
              : voided
              ? `${d.learnerName}'s attempt ${d.attemptNumber} at ${d.courseTitle} was voided by the exam integrity checks. It counts as used unless you give it back.`
              : `${d.learnerName}'s attempt ${d.attemptNumber} at ${d.courseTitle} was flagged by the exam integrity checks. The result is on hold until you decide.`,
          },
          { kind: 'p', text: 'Please open the attempt, look at what was recorded and choose a decision. If nobody decides within 3 working days, L&D will see it too.' },
          { kind: 'link', label: 'Open the review', url: `${base}/reviews/${encodeURIComponent(d.attemptId)}` },
        ],
        REVIEW_FOOTER,
      );
    }
    case 'REVIEW_OVERRIDDEN': {
      const d = data as TemplateData['REVIEW_OVERRIDDEN'];
      const blocks: Block[] = [
        { kind: 'p', text: `Hello ${d.managerName},` },
        {
          kind: 'p',
          text: `${d.decidedByName} (L&D) changed the decision on ${d.learnerName}'s attempt ${d.attemptNumber} at ${d.courseTitle}: from "${d.previousDecision}" to "${d.newDecision}".`,
        },
        { kind: 'p', text: `Their note: ${d.note}` },
      ];
      if (d.certificateRevoked) blocks.push({ kind: 'p', text: 'The certificate for this course was revoked.' });
      blocks.push({ kind: 'link', label: 'Open the review', url: `${base}/reviews/${encodeURIComponent(d.attemptId)}` });
      return build(`Review decision changed: ${d.learnerName}, ${d.courseTitle}`, blocks, REVIEW_FOOTER);
    }
    case 'GRADING_NEEDED': {
      const d = data as TemplateData['GRADING_NEEDED'];
      return build(
        `Work ready to grade: ${d.learnerName}, ${d.courseTitle}`,
        [
          { kind: 'p', text: `Hello ${d.managerName},` },
          { kind: 'p', text: `${d.learnerName} handed in attempt ${d.attemptNumber} at ${d.courseTitle}. It is waiting for your grade.` },
          { kind: 'p', text: 'Please open it, check the suggested points against the rubric and finalize the grade. If nobody grades it within 3 working days, L&D will see it too.' },
          { kind: 'link', label: 'Grade the work', url: `${base}/reviews/${encodeURIComponent(d.attemptId)}` },
        ],
        REVIEW_FOOTER,
      );
    }
    case 'REVIEW_DECIDED': {
      const d = data as TemplateData['REVIEW_DECIDED'];
      const attempt = `attempt ${d.attemptNumber} at ${d.courseTitle}`;
      const blocks: Block[] = [{ kind: 'p', text: `Hello ${d.learnerName},` }];
      if (d.changed) blocks.push({ kind: 'p', text: `The result of your ${attempt} was changed. This is the new result.` });
      if (d.outcome === 'PASSED') blocks.push({ kind: 'p', text: `Well done! You passed ${d.courseTitle} with attempt ${d.attemptNumber}.` });
      else if (d.outcome === 'RETURNED') blocks.push({ kind: 'p', text: `Your ${attempt} was returned to you for changes.` });
      else blocks.push({ kind: 'p', text: `Your ${attempt} was not accepted as a pass.` });
      if (d.outcome !== 'PASSED') {
        blocks.push({
          kind: 'p',
          text: d.canTryAgain ? 'You can try again: open the course in My Learning, where you also find any feedback.' : 'You cannot start another attempt now. Please talk to your manager about what to do next. Any feedback is in My Learning.',
        });
      }
      blocks.push(myLearning);
      const subject = { PASSED: 'You passed', NOT_PASSED: 'Not passed', TRY_AGAIN: 'Please try again', RETURNED: 'Returned for changes' }[d.outcome];
      return build(`${subject}: ${d.courseTitle}`, blocks, LEARNER_FOOTER);
    }
    case 'PURGE_FINISHED': {
      const d = data as TemplateData['PURGE_FINISHED'];
      const rows = `${d.deletedRows.toLocaleString('en-US')} ${many(d.deletedRows, 'row was', 'rows were')} deleted`;
      const blocks: Block[] = [
        { kind: 'p', text: `Hello ${d.name},` },
        {
          kind: 'p',
          text: d.completed
            ? `The data purge you started has finished. ${rows}.`
            : `The data purge you started did not finish. ${rows} before it stopped. The reason is on the Integrations & Retention page.`,
        },
        { kind: 'list', items: [`Data: ${d.dataClass}`, `Older than: ${formatEmailDate(d.cutoffDate)}`, `Archive: ${d.archiveFileName ?? 'none'}`] },
        { kind: 'link', label: 'Open Integrations & Retention', url: `${base}/integrations` },
      ];
      return build(`Data purge ${d.completed ? 'finished' : 'failed'}: ${d.dataClass}`, blocks, PURGE_FOOTER);
    }
    case 'BREAK_GLASS_USED': {
      const d = data as TemplateData['BREAK_GLASS_USED'];
      const blocks: Block[] = [
        { kind: 'p', text: `Hello ${d.name},` },
        {
          kind: 'p',
          text: `${d.ownAccount ? 'Your account' : `${d.adminName}, a Super Admin,`} signed in to SkillForge with a SkillForge password on ${d.at}, because the resource tracker could not check passwords.`,
        },
        {
          kind: 'p',
          text: d.ownAccount
            ? 'If this was you, there is nothing to do. If it was not you, tell another Super Admin at once and change your SkillForge password.'
            : 'If you expected this, there is nothing to do. If not, ask them, and deactivate the account on the People page if it was not them.',
        },
        { kind: 'link', label: 'Open SkillForge', url: base },
      ];
      return build(`Emergency sign-in used: ${d.adminName}`, blocks, SECURITY_FOOTER);
    }
    case 'TEST': {
      const d = data as TemplateData['TEST'];
      return build(
        'SkillForge test email',
        [
          { kind: 'p', text: `Hello ${d.name},` },
          { kind: 'p', text: 'This is a test email from SkillForge. If you can read it, email is working.' },
          { kind: 'link', label: 'Open SkillForge', url: base },
        ],
        'You get this email because you asked for a test email on the Integrations page.',
      );
    }
    default:
      throw new Error(`Unknown email template ${String(template)}`);
  }
}
