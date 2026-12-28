import { Injectable } from '@nestjs/common';
import { INTEGRITY_VERDICT_LABELS, RETURNED_NOTE, REVIEW_ACTION_LABELS, type ReviewDetail } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { pdfDateTime, type PdfFile } from '../../common/pdf/pdf-sheet';
import { AttemptPdfService, RUBRIC_COLUMNS } from '../learning/attempt-pdf.service';
import { ReviewService } from './review.service';

/** The reviewer's attempt summary PDF: the result, the integrity check and the decisions, as on the review screen. */
@Injectable()
export class ReviewPdfService {
  constructor(
    private readonly reviews: ReviewService,
    private readonly pdf: AttemptPdfService,
  ) {}

  async forReviewer(actor: Actor, meta: RequestMeta, attemptId: string): Promise<PdfFile> {
    // Refuses anyone who may not open the review.
    const d = await this.reviews.detail(actor, attemptId);
    const { sheet, zone, facts, finish } = await this.pdf.open(actor, meta, attemptId);
    sheet.facts([
      ...facts,
      ['Attempt', `Number ${d.attemptNumber}${d.givenBack ? ' (given back, does not count)' : ''}`],
      ['Started', pdfDateTime(d.startedAt, zone)],
      ['Handed in', pdfDateTime(d.submittedAt, zone)],
      ['Result', reviewerResult(d)],
      ['Score', d.score == null ? 'None' : `${d.score}%`],
      ...(d.passingScore == null ? [] : [['Pass mark', `${d.passingScore}%`] as const]),
    ]);

    // Final points only: a draft is not a result yet.
    const graded = (d.grading?.questions ?? []).flatMap((q) => q.items).filter((i) => i.finalPoints != null);
    if (graded.length > 0) {
      sheet.heading('Points');
      sheet.table(RUBRIC_COLUMNS, graded.map((i) => [i.label, `${i.finalPoints} of ${i.maxPoints}`]));
    }

    if (d.integrityScore != null || d.reviewReason) {
      sheet.heading('Integrity');
      sheet.facts([
        ...(d.reviewReason ? [['Why it was held', d.reviewReason] as const] : []),
        ...(d.integrityScore == null
          ? []
          : [['Integrity score', `${d.integrityScore}${d.integrityVerdict ? ` (${INTEGRITY_VERDICT_LABELS[d.integrityVerdict] ?? d.integrityVerdict})` : ''}`] as const]),
        ['Recorded history', d.chain.intact ? 'Complete and unchanged' : `Changed after it was written (first changed entry: ${d.chain.brokenAt})`],
      ]);
      if (d.integrity && d.integrity.breakdown.length > 0) {
        sheet.table(
          [
            { label: 'What was recorded', width: 4 },
            { label: 'Count', width: 1, align: 'right' },
            { label: 'Points lost', width: 1, align: 'right' },
          ],
          d.integrity.breakdown.map((r) => [r.label, r.rule === 'TAB_AWAY_TOTAL_SECONDS' ? `${r.count} seconds` : String(r.count), String(r.pointsLost)]),
        );
      }
      sheet.note('A recorded event can have an innocent cause. Treat it as one piece of evidence, together with what the person says.');
    }

    sheet.heading('Decisions and notes');
    if (d.history.length === 0) sheet.paragraph('No decision yet.');
    for (const h of d.history) {
      const what = `${REVIEW_ACTION_LABELS[h.action]}${h.previousDecisionId ? ' (changed an earlier decision)' : ''}${h.giveBack ? ', attempt given back' : ''}`;
      sheet.note(`${what}: ${h.decidedBy.fullName} as ${h.decidedAs === 'LND' ? 'L&D' : 'manager'}, ${pdfDateTime(h.at, zone)}`);
      sheet.paragraph(h.note);
    }
    return finish();
  }
}

function reviewerResult(d: ReviewDetail): string {
  if (d.status === 'GRADING') return 'Waiting to be graded';
  if (d.status === 'NEEDS_REVIEW') return 'Under review';
  if (d.status === 'VOIDED') return 'Voided';
  if (d.status === 'PASSED') return 'Passed';
  return d.grading?.resultNote === RETURNED_NOTE ? 'Returned for changes' : 'Not passed';
}
