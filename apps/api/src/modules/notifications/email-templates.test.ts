import { describe, expect, it } from 'vitest';
import { escapeHtml, formatEmailDate, renderEmail } from './email-templates';
import { shortMailError } from './mail-transport';

const BASE = 'https://skillforge.skillforge.test/';

describe('email templates', () => {
  it('asks the manager to review a flagged or voided attempt, with a link to the review (ADR-024)', () => {
    const base = { managerName: 'Marcus', learnerName: 'Ana <i>', courseTitle: 'Secure Coding', attemptNumber: 2, attemptId: '01900000-0000-7000-8000-000000000001' };
    const flagged = renderEmail('REVIEW_NEEDED', { ...base, status: 'NEEDS_REVIEW' }, BASE);
    expect(flagged.subject).toBe('Attempt needs your review: Ana <i>, Secure Coding');
    expect(flagged.text).toContain('The result is on hold until you decide.');
    expect(flagged.text).toContain('Open the review: https://skillforge.skillforge.test/reviews/01900000-0000-7000-8000-000000000001');
    expect(flagged.html).not.toContain('<i>');
    expect(flagged.text).not.toMatch(/integrity score|\d+ points/i);
    const voided = renderEmail('REVIEW_NEEDED', { ...base, status: 'VOIDED' }, BASE);
    expect(voided.text).toContain('counts as used unless you give it back');
    const changed = renderEmail(
      'REVIEW_OVERRIDDEN',
      { ...base, previousDecision: 'Approved pass', newDecision: 'Confirmed fail', decidedByName: 'Helena', note: 'Shared answers.', certificateRevoked: true },
      BASE,
    );
    expect(changed.text).toContain('Helena (L&D) changed the decision');
    expect(changed.text).toContain('from "Approved pass" to "Confirmed fail"');
    expect(changed.text).toContain('The certificate for this course was revoked.');
  });

  it('tells the learner the result of a review in neutral words, with what to do next', () => {
    const base = { learnerName: 'Ana', courseTitle: 'Secure Coding', attemptNumber: 2, changed: false };
    const passed = renderEmail('REVIEW_DECIDED', { ...base, outcome: 'PASSED', canTryAgain: false }, BASE);
    expect(passed.subject).toBe('You passed: Secure Coding');
    const again = renderEmail('REVIEW_DECIDED', { ...base, outcome: 'TRY_AGAIN', canTryAgain: true }, BASE);
    expect(again.text).toContain('You can try again');
    const last = renderEmail('REVIEW_DECIDED', { ...base, outcome: 'NOT_PASSED', canTryAgain: false, changed: true }, BASE);
    expect(last.text).toContain('was changed');
    expect(last.text).toContain('cannot start another attempt');
    const returned = renderEmail('REVIEW_DECIDED', { ...base, outcome: 'RETURNED', canTryAgain: true }, BASE);
    expect(returned.text).toContain('returned to you for changes');
    for (const e of [passed, again, last, returned]) expect(e.text).not.toMatch(/integrity|flagged|void|review/i);
  });

  it('says how a data purge ended, and points to the page for the reason of a failure', () => {
    const base = { name: 'Ana', dataClass: 'Outbox events', cutoffDate: '2025-12-28', deletedRows: 1200, archiveFileName: null };
    const done = renderEmail('PURGE_FINISHED', { ...base, completed: true }, BASE);
    expect(done.subject).toBe('Data purge finished: Outbox events');
    expect(done.text).toContain('1,200 rows were deleted');
    expect(renderEmail('PURGE_FINISHED', { ...base, completed: false }, BASE).text).toContain('did not finish');
  });

  it('tells Super Admins about an emergency sign-in, with other advice for the person whose account it was', () => {
    const d = { name: 'Ana', adminName: 'Marcus Reid', at: '28 December 2026 at 14:05 (Asia/Kolkata)' };
    const other = renderEmail('BREAK_GLASS_USED', { ...d, ownAccount: false }, BASE);
    expect(other.subject).toBe('Emergency sign-in used: Marcus Reid');
    expect(other.text).toContain('Marcus Reid, a Super Admin, signed in');
    expect(other.text).toContain('cannot be turned off');
    expect(renderEmail('BREAK_GLASS_USED', { ...d, ownAccount: true }, BASE).text).toContain('change your SkillForge password');
  });

  it('escapes every value in the HTML part and keeps the text part readable', () => {
    const e = renderEmail(
      'ASSIGNMENT_CREATED',
      { learnerName: 'Ana <b>Bold</b>', bundleTitle: 'Safety & "Quotes" <script>alert(1)</script>', courses: ['<img src=x onerror=alert(1)>'], startDate: '2027-01-04', dueDate: '2027-01-29', assignedByName: 'Marcus Reid' },
      BASE,
    );
    expect(e.html).not.toContain('<script>');
    expect(e.html).not.toContain('<img');
    expect(e.html).not.toContain('<b>');
    expect(e.html).toContain('Safety &amp; &quot;Quotes&quot; &lt;script&gt;');
    expect(e.text).toContain('Safety & "Quotes" <script>alert(1)</script>');
    expect(e.text).toContain('Marcus Reid assigned new training to you');
    expect(e.text).toContain('Please finish by Friday, January 29, 2027.');
    expect(e.subject).toBe('New training for you: Safety & "Quotes" <script>alert(1)</script>');
  });

  it('builds links from the app address, with no images or tracking', () => {
    const e = renderEmail('DUE_SOON', { learnerName: 'Ana', bundleTitle: 'Onboarding', dueDate: '2027-01-08', coursesLeft: ['Clean Desk'] }, BASE);
    expect(e.text).toContain('Open My Learning: https://skillforge.skillforge.test/my-learning');
    expect(e.html).toContain('href="https://skillforge.skillforge.test/my-learning"');
    expect(e.html).not.toMatch(/<img/i);
    expect(e.subject).toBe('Reminder: Onboarding is due on Friday, January 8, 2027');
    const m = renderEmail('OVERDUE_MANAGER', { managerName: 'Marcus', learnerName: 'Ana', bundleTitle: 'Onboarding', dueDate: '2027-01-08', coursesLeft: ['Clean Desk'] }, BASE);
    expect(m.text).toContain('https://skillforge.skillforge.test/matrix');
    expect(m.text).toContain('because you manage this person');
  });

  it('puts the verification link in the certificate email, and drops a link that is not http or https', () => {
    const ok = renderEmail('CERTIFICATE_ISSUED', { learnerName: 'Ana', courseTitle: 'Clean Desk', verificationUrl: 'https://skillforge.skillforge.test/verify/abc', expiresAt: '2027-12-18T10:00:00.000Z' }, BASE);
    expect(ok.text).toContain('Check the certificate: https://skillforge.skillforge.test/verify/abc');
    expect(ok.text).toContain('valid until Saturday, December 18, 2027');
    const bad = renderEmail('CERTIFICATE_ISSUED', { learnerName: 'Ana', courseTitle: 'Clean Desk', verificationUrl: 'javascript:alert(1)', expiresAt: null }, BASE);
    expect(bad.html).not.toContain('javascript:');
    expect(bad.text).not.toContain('valid until');
  });

  it('keeps the subject on one line', () => {
    const e = renderEmail('OVERDUE', { learnerName: 'Ana', bundleTitle: 'Line one\r\nBcc: someone@skillforge.test', dueDate: '2027-01-08', coursesLeft: ['A'] }, BASE);
    expect(e.subject).not.toMatch(/[\r\n]/);
  });

  it('explains how to stop the emails', () => {
    const e = renderEmail('OVERDUE', { learnerName: 'Ana', bundleTitle: 'X', dueDate: '2027-01-08', coursesLeft: ['A'] }, BASE);
    expect(e.text).toContain('turn off "Email me about my training"');
  });

  it('helpers', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    expect(formatEmailDate('not a date')).toBe('not a date');
  });
});

describe('shortMailError', () => {
  it('keeps the code and the server reply, short, without the password or user name', () => {
    const err = Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535, response: '535 5.7.8 Username and Password not accepted for relay-user with s3cret-pass' });
    const text = shortMailError(err, ['s3cret-pass', 'relay-user']);
    expect(text).toBe('EAUTH 535 535 5.7.8 Username and Password not accepted for *** with ***');
    expect(shortMailError({ message: 'x'.repeat(400) }).length).toBeLessThanOrEqual(250);
  });
});
