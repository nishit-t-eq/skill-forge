import { z } from 'zod';
import type { BundleSummary } from './api-types';
import { certificateConfigSchema } from './certificates';
import { flashcardDeckSchema } from './flashcards';
import { guidedConfigSchema } from './guided';
import { scormPackageRefSchema } from './scorm';
import { testConfigSchema } from './tests';
import { homeworkConfigSchema } from './written';

/** Content Studio shared definitions (spec 2026-12-16-content-studio-design, ADR-011/012). */

export const MODULE_TYPES = [
  'SCORM_2004',
  'SCORM_12',
  'ASSET_QUIZ',
  'FLASHCARDS',
  'PRACTICE_TEST',
  'HOMEWORK_HELPER',
  'GUIDED_LEARNING',
  'DESCRIPTIVE_EXAM',
] as const;
export type ModuleTypeCode = (typeof MODULE_TYPES)[number];

/** Module types that can be authored in Content Studio today. The others arrive in later parts. */
export const AUTHORABLE_MODULE_TYPES = [
  'ASSET_QUIZ',
  'PRACTICE_TEST',
  'FLASHCARDS',
  'GUIDED_LEARNING',
  'DESCRIPTIVE_EXAM',
  'HOMEWORK_HELPER',
  'SCORM_2004',
  'SCORM_12',
] as const satisfies readonly ModuleTypeCode[];

/** Course types graded by a person with a rubric through the review queue (Part 4b, ADR-025). */
export const WRITTEN_MODULE_TYPES = ['DESCRIPTIVE_EXAM', 'HOMEWORK_HELPER'] as const satisfies readonly ModuleTypeCode[];
export const isWrittenModule = (t: string) => (WRITTEN_MODULE_TYPES as readonly string[]).includes(t);
export type AuthorableModuleType = (typeof AUTHORABLE_MODULE_TYPES)[number];

export const MODULE_TYPE_LABELS: Record<ModuleTypeCode, string> = {
  SCORM_2004: 'SCORM 2004',
  SCORM_12: 'SCORM 1.2',
  ASSET_QUIZ: 'Quiz',
  FLASHCARDS: 'Flashcards',
  PRACTICE_TEST: 'Practice Test',
  HOMEWORK_HELPER: 'Homework',
  GUIDED_LEARNING: 'Guided Learning',
  DESCRIPTIVE_EXAM: 'Descriptive Exam',
};

/** File kinds accepted by uploads. The type is decided from the file's bytes, never from its name. */
export const ASSET_KINDS = ['PDF', 'DOCX', 'MP4', 'PNG', 'JPEG', 'WEBP', 'MARKDOWN'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export const ASSET_KIND_MIME: Record<AssetKind, string> = {
  PDF: 'application/pdf',
  DOCX: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  MP4: 'video/mp4',
  PNG: 'image/png',
  JPEG: 'image/jpeg',
  WEBP: 'image/webp',
  MARKDOWN: 'text/markdown',
};

export const ASSET_KIND_LABELS: Record<AssetKind, string> = {
  PDF: 'PDF',
  DOCX: 'Word',
  MP4: 'Video',
  PNG: 'Image',
  JPEG: 'Image',
  WEBP: 'Image',
  MARKDOWN: 'Markdown',
};

export function assetKindFromMime(mime: string): AssetKind | null {
  const hit = (Object.entries(ASSET_KIND_MIME) as [AssetKind, string][]).find(([, m]) => m === mime);
  return hit ? hit[0] : null;
}

/** 250 MB (master spec 5.3). nginx allows 260 MB for the multipart overhead. */
export const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;

export const MIN_COURSE_HOURS = 0.5;
export const MAX_COURSE_HOURS = 200;

const halfHourSteps = (min: number, max: number) =>
  z
    .number()
    .min(min)
    .max(max)
    .refine((h) => Number.isInteger(h * 2), 'Use steps of 0.5 hours');

export const courseHoursSchema = halfHourSteps(MIN_COURSE_HOURS, MAX_COURSE_HOURS);

/** One content item of a course: an asset with its role and the share that must be viewed. */
export const contentItemSchema = z.object({
  assetId: z.string().uuid(),
  role: z.enum(['PRIMARY', 'SUPPLEMENTAL']),
  requiredPct: z.number().int().min(0).max(100),
});
export type ContentItem = z.infer<typeof contentItemSchema>;

/**
 * Draft configuration: the files; for a Quiz, Practice Test or Descriptive Exam the test settings;
 * for Homework the instructions, starter files and rubric; for Flashcards the deck;
 * for Guided Learning the steps; whether passing issues a certificate (ADR-018). Parts that do not apply
 * are null; a certificate that is off is null too.
 */
export const courseConfigSchema = z.object({
  contentItems: z.array(contentItemSchema).max(30).default([]),
  test: testConfigSchema.nullable().default(null),
  flashcards: flashcardDeckSchema.nullable().default(null),
  guided: guidedConfigSchema.nullable().default(null),
  /** Homework only (spec 7.1). */
  homework: homeworkConfigSchema.nullable().default(null),
  certificate: certificateConfigSchema.nullable().default(null),
  /**
   * SCORM courses only: the uploaded package (ADR-026). Set by the package upload, never by a draft
   * save: the server keeps its own value and ignores this field in a save.
   */
  scorm: scormPackageRefSchema.nullable().default(null),
});
export type CourseConfig = z.infer<typeof courseConfigSchema>;

const tag = z.string().trim().min(1).max(40);

export const createCourseSchema = z.object({
  title: z.string().trim().min(3).max(200),
  moduleType: z.enum(AUTHORABLE_MODULE_TYPES),
  category: z.string().trim().max(100).nullable().optional(),
});
export type CreateCourseInput = z.infer<typeof createCourseSchema>;

export const updateCourseDetailsSchema = z.object({
  title: z.string().trim().min(3).max(200),
  category: z.string().trim().max(100).nullable(),
  description: z.string().trim().max(5000).nullable(),
  skillTags: z.array(tag).max(20),
});
export type UpdateCourseDetailsInput = z.infer<typeof updateCourseDetailsSchema>;

export const updateDraftSchema = z.object({
  config: courseConfigSchema,
  estimatedHours: courseHoursSchema.nullable(),
  passingScore: z.number().min(0).max(100).nullable(),
  maxAttempts: z.number().int().min(1).max(100).nullable(),
  timeLimitMinutes: z.number().int().min(1).max(600).nullable(),
  isProctored: z.boolean(),
});
export type UpdateDraftInput = z.infer<typeof updateDraftSchema>;

export const listQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  kind: z.enum(ASSET_KINDS).optional(),
});

export const bundleItemSchema = z.object({
  courseId: z.string().uuid(),
  isRequired: z.boolean(),
});

export const saveBundleSchema = z.object({
  title: z.string().trim().min(3).max(200),
  description: z.string().trim().max(2000).nullable(),
  targetStack: z.string().trim().max(120).nullable(),
  items: z
    .array(bundleItemSchema)
    .max(50)
    .refine((items) => new Set(items.map((i) => i.courseId)).size === items.length, 'A course can be in a bundle only once'),
});
export type SaveBundleInput = z.infer<typeof saveBundleSchema>;

export const auditQuerySchema = z.object({
  actorId: z.string().uuid().optional(),
  action: z.string().trim().max(100).optional(),
  resourceType: z.string().trim().max(60).optional(),
  resourceId: z.string().trim().max(64).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Keyset cursor: return entries with id lower than this. */
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type AuditQuery = z.infer<typeof auditQuerySchema>;

// ---------- Response types ----------

export interface AssetItem {
  id: string;
  name: string;
  kind: AssetKind;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  pageCount: number | null;
  durationSeconds: number | null;
  uploadedBy: { id: string; fullName: string };
  createdAt: string;
  usedIn: { courseId: string; title: string; published: boolean }[];
}

export interface UploadAssetResponse {
  asset: AssetItem;
  /** An earlier, identical file in the library (same SHA-256), if any. */
  duplicateOf: { id: string; name: string } | null;
}

/** Space the company's files take on the server, against its quota (null = no quota). */
export interface AssetStorageUsage {
  usedBytes: number;
  quotaBytes: number | null;
}

const GB = 1024 ** 3;

/** Whether adding `incomingBytes` would take the company past its quota. A null or zero quota means no limit. */
export function exceedsQuota(usedBytes: number, incomingBytes: number, quotaBytes: number | null): boolean {
  if (!quotaBytes || quotaBytes <= 0) return false;
  return usedBytes + incomingBytes > quotaBytes;
}

function gb(bytes: number): string {
  const v = bytes / GB;
  if (v === 0) return '0';
  if (v < 0.1) return '< 0.1';
  return v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
}

/** "12.4 GB of 50 GB used", or "12.4 GB used" without a quota. */
export function storageUsageLabel(usage: AssetStorageUsage): string {
  if (!usage.quotaBytes) return `${gb(usage.usedBytes)} GB used`;
  return `${gb(usage.usedBytes)} GB of ${gb(usage.quotaBytes)} GB used`;
}

export interface CourseListItem {
  id: string;
  title: string;
  category: string | null;
  moduleType: ModuleTypeCode;
  estimatedHours: number | null;
  currentVersion: number | null;
  publishedAt: string | null;
  hasUnpublishedChanges: boolean;
  updatedAt: string;
}

export interface CourseDraft {
  moduleType: ModuleTypeCode;
  config: CourseConfig;
  estimatedHours: number | null;
  passingScore: number | null;
  maxAttempts: number | null;
  timeLimitMinutes: number | null;
  isProctored: boolean;
  updatedAt: string;
  updatedBy: { id: string; fullName: string };
}

export interface ChangeSummaryEntry {
  field: string;
  label: string;
  before?: string | number | boolean | null;
  after?: string | number | boolean | null;
}

export interface CourseVersionItem {
  id: string;
  versionNumber: number;
  moduleType: ModuleTypeCode;
  estimatedHours: number;
  publishedAt: string | null;
  publishedBy: { id: string; fullName: string } | null;
  contentHash: string;
  changeSummary: ChangeSummaryEntry[];
}

/** One published version, read-only (Versions tab). */
export interface CourseVersionDetail extends CourseVersionItem {
  passingScore: number | null;
  maxAttempts: number | null;
  timeLimitMinutes: number | null;
  isProctored: boolean;
  config: CourseConfig;
  assets: Pick<AssetItem, 'id' | 'name' | 'kind' | 'pageCount' | 'durationSeconds'>[];
}

export interface CourseDetail {
  id: string;
  title: string;
  category: string | null;
  description: string | null;
  skillTags: string[];
  draft: CourseDraft;
  /** Assets referenced by the draft, for display. */
  assets: Pick<AssetItem, 'id' | 'name' | 'kind' | 'pageCount' | 'durationSeconds'>[];
  currentVersion: CourseVersionItem | null;
  hasUnpublishedChanges: boolean;
  activeAssignments: number;
}

export interface PublishProblem {
  field: string;
  message: string;
}

/** One bundle for the bundle editor. */
export interface BundleDetail extends Omit<BundleSummary, 'courses'> {
  items: {
    courseId: string;
    title: string;
    moduleType: ModuleTypeCode | null;
    estimatedHours: number | null;
    isRequired: boolean;
  }[];
}

export interface AuditLogEntry {
  id: number;
  createdAt: string;
  actor: { id: string | null; email: string | null; fullName: string | null };
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  details: Record<string, unknown> | null;
}

export interface AuditLogPage {
  entries: AuditLogEntry[];
  /** Pass as `before` for the next page; null when there is none. */
  nextBefore: number | null;
}
