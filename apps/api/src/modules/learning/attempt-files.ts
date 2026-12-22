import { submissionKindFromMime, type LearnerGrading, type LearnerRubricResult, type SubmissionFileView, type FrozenTest } from '@skillforge/shared';
import type { Kysely } from 'kysely';
import type { Database } from '../../db/types';

/** Hand-in files per attempt, in the order they were added (ADR-025). */
export async function attemptFiles(db: Kysely<Database>, attemptIds: string[]): Promise<Map<string, SubmissionFileView[]>> {
  const out = new Map<string, SubmissionFileView[]>();
  if (attemptIds.length === 0) return out;
  const rows = await db
    .selectFrom('attempt_files as f')
    .innerJoin('content_assets as a', 'a.id', 'f.asset_id')
    .select(['f.attempt_id', 'a.id', 'a.original_filename', 'a.mime_type', 'a.size_bytes', 'f.created_at'])
    .where('f.attempt_id', 'in', attemptIds)
    .orderBy('f.sort_order')
    .orderBy('f.created_at')
    .execute();
  for (const r of rows) {
    const list = out.get(r.attempt_id) ?? [];
    list.push({
      id: r.id,
      name: r.original_filename,
      kind: submissionKindFromMime(r.mime_type) ?? 'ZIP',
      sizeBytes: Number(r.size_bytes),
      uploadedAt: new Date(r.created_at).toISOString(),
    });
    out.set(r.attempt_id, list);
  }
  return out;
}

export interface RubricScoreRow {
  questionKey: string;
  itemKey: string;
  draftPoints: number;
  finalPoints: number | null;
}

export async function rubricScores(db: Kysely<Database>, attemptId: string): Promise<RubricScoreRow[]> {
  const rows = await db.selectFrom('attempt_rubric_scores').select(['question_key', 'item_key', 'draft_points', 'final_points']).where('attempt_id', '=', attemptId).execute();
  return rows.map((r) => ({
    questionKey: r.question_key,
    itemKey: r.item_key,
    draftPoints: Number(r.draft_points),
    finalPoints: r.final_points == null ? null : Number(r.final_points),
  }));
}

/**
 * What the learner sees of a graded written attempt (ADR-025): final points per rubric item and the
 * feedback. Never keywords, the model answer or the draft points. Null until a person finalized it.
 */
export function learnerGrading(
  test: FrozenTest,
  questionKeys: string[],
  scores: RubricScoreRow[],
  feedback: string | null,
  resultNote: string | null,
): LearnerGrading | null {
  const items: LearnerRubricResult[] = [];
  const byKey = new Map(test.questions.map((q) => [q.key, q]));
  for (const key of questionKeys) {
    for (const item of byKey.get(key)?.written?.items ?? []) {
      const s = scores.find((x) => x.questionKey === key && x.itemKey === item.key);
      if (s?.finalPoints == null) continue;
      items.push({ questionKey: key, itemKey: item.key, label: item.label, maxPoints: item.maxPoints, points: s.finalPoints });
    }
  }
  if (items.length === 0 && !resultNote) return null;
  const round2 = (n: number) => Math.round(n * 100) / 100;
  return {
    items,
    pointsEarned: round2(items.reduce((s, i) => s + i.points, 0)),
    pointsPossible: round2(questionKeys.reduce((s, k) => s + (byKey.get(k)?.points ?? 0), 0)),
    feedback,
    resultNote,
  };
}
