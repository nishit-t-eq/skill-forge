import type { ColumnType, Generated, Insertable, Selectable } from 'kysely';

/** Hand-maintained table types (ADR-002). Keep in step with migrations/. */

type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
type UpdatedAt = ColumnType<Date, Date | string | undefined, Date | string>;
type Json<T> = ColumnType<T, string, string>;
type NullableJson<T> = ColumnType<T | null, string | null | undefined, string | null>;
type NullableDt = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;

export type ResourceModel = 'DEDICATED' | 'FLOATING' | 'BENCH' | 'UNASSIGNED';
export type ModuleType =
  | 'SCORM_2004'
  | 'SCORM_12'
  | 'ASSET_QUIZ'
  | 'FLASHCARDS'
  | 'PRACTICE_TEST'
  | 'HOMEWORK_HELPER'
  | 'GUIDED_LEARNING'
  | 'DESCRIPTIVE_EXAM';

export interface TenantsTable {
  id: string;
  name: string;
  primary_domain: string;
  settings: Json<Record<string, unknown>>;
  /** A SCORM pass faster than this many minutes waits for review; 0 = off (ADR-029). */
  scorm_min_pass_minutes: ColumnType<number, number | undefined, number>;
  /** IANA zone for business dates: today, due, overdue, matrix week, reports (ADR-030). Default Asia/Kolkata. */
  time_zone: ColumnType<string, string | undefined, string>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface DepartmentsTable {
  id: string;
  tenant_id: string;
  parent_id: string | null;
  name: string;
  google_org_unit_path: string | null;
  deleted_at: NullableDt;
  created_at: CreatedAt;
}

export interface UsersTable {
  id: string;
  tenant_id: string;
  google_sub: string | null;
  password_hash: ColumnType<string | null, string | null | undefined, string | null>;
  password_temporary: ColumnType<number, number | undefined, number>;
  password_expires_at: NullableDt;
  password_changed_at: NullableDt;
  failed_sign_ins: ColumnType<number, number | undefined, number>;
  locked_until: NullableDt;
  /** Marked by a Super Admin as a local account: signs in with a SkillForge password while tracker sign-in is on (ADR-034). */
  local_sign_in: ColumnType<number, number | undefined, number>;
  email: string;
  employee_code: string | null;
  full_name: string;
  job_title: string | null;
  tech_stack: string | null;
  department_id: string | null;
  manager_id: string | null;
  resource_model: ColumnType<ResourceModel, ResourceModel | undefined, ResourceModel>;
  weekly_capacity_hours: ColumnType<number, number | undefined, number>;
  status: ColumnType<'ACTIVE' | 'SUSPENDED' | 'OFFBOARDED', 'ACTIVE' | 'SUSPENDED' | 'OFFBOARDED' | undefined, 'ACTIVE' | 'SUSPENDED' | 'OFFBOARDED'>;
  /** When the person was deactivated (migration 0023); NULL while active. */
  offboarded_at: NullableDt;
  /** When the tracker sync first saw the person inactive in the tracker (migration 0026); NULL otherwise. */
  tracker_inactive_since: NullableDt;
  tracker_person_id: ColumnType<number | null, number | null | undefined, number | null>;
  tracker_match_by: ColumnType<'EMAIL' | 'EMPLOYEE_ID' | null, 'EMAIL' | 'EMPLOYEE_ID' | null | undefined, 'EMAIL' | 'EMPLOYEE_ID' | null>;
  tracker_person_pending_id: ColumnType<number | null, number | null | undefined, number | null>;
  /** "Email me about my training" (ADR-021). 1 = on. */
  email_notifications: ColumnType<number, number | undefined, number>;
  last_login_at: NullableDt;
  deleted_at: NullableDt;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface RolesTable {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  description: string | null;
  permissions: Json<string[]>;
  is_system: ColumnType<number, boolean | number | undefined, boolean | number>;
  created_at: CreatedAt;
}

export interface UserRolesTable {
  id: string;
  user_id: string;
  role_id: string;
  scope_type: ColumnType<'TENANT' | 'DEPARTMENT' | 'SELF', 'TENANT' | 'DEPARTMENT' | 'SELF' | undefined, never>;
  scope_id: string | null;
  assigned_by: string | null;
  created_at: CreatedAt;
}

export interface CoursesTable {
  id: string;
  tenant_id: string;
  title: string;
  category: string | null;
  description: string | null;
  skill_tags: NullableJson<string[]>;
  current_version_id: string | null;
  deleted_at: NullableDt;
  created_by: string;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface CourseVersionsTable {
  id: string;
  course_id: string;
  version_number: number;
  module_type: ModuleType;
  estimated_hours: ColumnType<number, number | undefined, number>;
  config: Json<Record<string, unknown>>;
  passing_score: number | null;
  time_limit_minutes: number | null;
  /** NULL means unlimited (migration 0006). */
  max_attempts: ColumnType<number | null, number | null | undefined, number | null>;
  is_proctored: ColumnType<number, boolean | number | undefined, boolean | number>;
  integrity_policy_id: string | null;
  content_hash: string;
  change_summary: NullableJson<Record<string, unknown>[]>;
  published_at: NullableDt;
  published_by: string | null;
  created_by: string;
  created_at: CreatedAt;
}

export interface CourseDraftsTable {
  course_id: string;
  tenant_id: string;
  module_type: ModuleType;
  config: Json<Record<string, unknown>>;
  estimated_hours: number | null;
  passing_score: number | null;
  max_attempts: number | null;
  time_limit_minutes: number | null;
  is_proctored: ColumnType<number, boolean | number | undefined, boolean | number>;
  updated_by: string;
  updated_at: UpdatedAt;
}

export interface CourseVersionAssetsTable {
  course_version_id: string;
  asset_id: string;
}

export type AssetRole = 'PRIMARY_CONTENT' | 'SUPPLEMENTAL' | 'SCORM_ZIP' | 'VIDEO' | 'PDF' | 'DOC' | 'IMAGE' | 'SUBMISSION';
export interface ContentAssetsTable {
  id: string;
  tenant_id: string;
  course_version_id: string | null;
  asset_role: AssetRole;
  original_filename: string;
  storage_key: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  duration_seconds: number | null;
  page_count: number | null;
  extracted_text: string | null;
  uploaded_by: string;
  deleted_at: NullableDt;
  /** When the purge job removed the file from disk (ADR-011 addendum). The row stays for history. */
  purged_at: NullableDt;
  created_at: CreatedAt;
}

/** SCORM packages (migration 0018, ADR-026). */
export interface ScormPackagesTable {
  id: string;
  tenant_id: string;
  course_id: string;
  asset_id: string;
  scorm_version: '2004' | '1.2';
  schema_version: string | null;
  title: string;
  launch_href: string;
  manifest: Json<Record<string, unknown>>;
  file_count: number;
  unpacked_bytes: number;
  zip_sha256: string;
  uploaded_by: string;
  created_at: CreatedAt;
}

/** A SCORM attempt's run-time values (migration 0018, ADR-026). */
export interface ScormRuntimeStateTable {
  attempt_id: string;
  tenant_id: string;
  enrollment_id: string;
  package_id: string;
  cmi: Json<Record<string, string>>;
  completion_status: ColumnType<string, string | undefined, string>;
  success_status: ColumnType<string, string | undefined, string>;
  score_scaled: ColumnType<number | null, number | null | undefined, number | null>;
  progress_measure: ColumnType<number | null, number | null | undefined, number | null>;
  total_seconds: ColumnType<number, number | undefined, number>;
  last_exit: ColumnType<string | null, string | null | undefined, string | null>;
  commit_count: ColumnType<number, number | undefined, number>;
  counted_sessions: NullableJson<string[]>;
  updated_at: UpdatedAt;
}

export interface BundlesTable {
  id: string;
  tenant_id: string;
  title: string;
  description: string | null;
  target_stack: string | null;
  deleted_at: NullableDt;
  created_by: string;
  created_at: CreatedAt;
}

export interface BundleItemsTable {
  id: string;
  bundle_id: string;
  course_id: string;
  sequence_order: number;
  is_required: ColumnType<number, boolean | number | undefined, boolean | number>;
}

export type AssignmentStatus = 'ACTIVE' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED';
export interface AssignmentsTable {
  id: string;
  tenant_id: string;
  assignee_id: string;
  assigned_by_id: string;
  bundle_id: string;
  reason: 'BENCH' | 'SKILL_GAP' | 'MANDATORY' | 'ONBOARDING' | 'CUSTOM';
  priority: ColumnType<'LOW' | 'NORMAL' | 'HIGH', 'LOW' | 'NORMAL' | 'HIGH' | undefined, 'LOW' | 'NORMAL' | 'HIGH'>;
  start_date: string | null;
  end_date: string | null;
  due_date: string | null;
  scheduled_hours_per_day: number | null;
  status: ColumnType<AssignmentStatus, AssignmentStatus | undefined, AssignmentStatus>;
  /** Cancel and reassign (ADR-030, migration 0024). */
  cancel_reason: ColumnType<string | null, string | null | undefined, string | null>;
  cancelled_by: ColumnType<string | null, string | null | undefined, string | null>;
  cancelled_at: NullableDt;
  /** The assignment created for another person when this one was reassigned. */
  replaced_by_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** Marked complete by hand by an L&D Admin, with a note. */
  completion_note: ColumnType<string | null, string | null | undefined, string | null>;
  completed_manually_by: ColumnType<string | null, string | null | undefined, string | null>;
  completed_manually_at: NullableDt;
  deleted_at: NullableDt;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export type BlockType = 'LEARNING' | 'PRACTICE' | 'EXAM' | 'REVIEW';
export type BlockStatus = 'PLANNED' | 'IN_PROGRESS' | 'COMPLETED' | 'SKIPPED';
export interface LearningScheduleBlocksTable {
  id: string;
  tenant_id: string;
  user_id: string;
  assignment_id: string | null;
  course_id: string;
  schedule_date: string;
  planned_hours: number;
  block_type: ColumnType<BlockType, BlockType | undefined, BlockType>;
  status: ColumnType<BlockStatus, BlockStatus | undefined, BlockStatus>;
  color_token: string | null;
  created_by: string | null;
  created_at: CreatedAt;
}

export type EnrollmentStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'PASSED' | 'FAILED' | 'LOCKED' | 'EXPIRED';
export interface EnrollmentsTable {
  id: string;
  assignment_id: string;
  course_id: string;
  course_version_id: string;
  status: ColumnType<EnrollmentStatus, EnrollmentStatus | undefined, EnrollmentStatus>;
  progress_pct: ColumnType<number, number | undefined, number>;
  /** NULL = unlimited (decision U6). */
  allowed_attempts: ColumnType<number | null, number | null | undefined, number | null>;
  started_at: NullableDt;
  completed_at: NullableDt;
  /** MANUAL: an L&D Admin marked the course passed by hand (ADR-030). NULL: the learner's own pass. */
  completion_source: ColumnType<'MANUAL' | null, 'MANUAL' | null | undefined, 'MANUAL' | null>;
}

export type QuestionTypeCode = 'MCQ_SINGLE' | 'MCQ_MULTI' | 'TRUE_FALSE' | 'SHORT_ANSWER' | 'DESCRIPTIVE' | 'CODE' | 'FILE_UPLOAD' | 'WRITTEN';

export interface QuestionBankItemsTable {
  id: string;
  tenant_id: string;
  course_version_id: ColumnType<string | null, string | null | undefined, string | null>;
  question_type: QuestionTypeCode;
  prompt: string;
  /** [{id, text, isCorrect}] */
  options: NullableJson<{ id: string; text: string; isCorrect: boolean }[]>;
  correct_answer: NullableJson<unknown>;
  rubric: NullableJson<unknown>;
  points: ColumnType<number, number | undefined, number>;
  difficulty: ColumnType<'EASY' | 'MEDIUM' | 'HARD', 'EASY' | 'MEDIUM' | 'HARD' | undefined, 'EASY' | 'MEDIUM' | 'HARD'>;
  explanation: ColumnType<string | null, string | null | undefined, string | null>;
  hint: ColumnType<string | null, string | null | undefined, string | null>;
  tags: NullableJson<string[]>;
  created_by: ColumnType<string | null, string | null | undefined, string | null>;
  updated_by: ColumnType<string | null, string | null | undefined, string | null>;
  deleted_at: NullableDt;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export type AttemptStatus = 'IN_PROGRESS' | 'SUBMITTED' | 'GRADING' | 'PASSED' | 'FAILED' | 'VOIDED' | 'NEEDS_REVIEW';

export interface AttemptsTable {
  id: string;
  enrollment_id: string;
  course_version_id: string;
  attempt_number: number;
  status: ColumnType<AttemptStatus, AttemptStatus | undefined, AttemptStatus>;
  started_at: ColumnType<Date, Date | string, Date | string>;
  deadline_at: NullableDt;
  submitted_at: NullableDt;
  score: ColumnType<number | null, number | null | undefined, number | null>;
  passed: ColumnType<number | null, boolean | number | null | undefined, boolean | number | null>;
  integrity_score: ColumnType<number | null, number | null | undefined, number | null>;
  integrity_verdict: ColumnType<'CLEAN' | 'REVIEW' | 'INVALID' | null, 'CLEAN' | 'REVIEW' | 'INVALID' | null | undefined, 'CLEAN' | 'REVIEW' | 'INVALID' | null>;
  /** The policy version the attempt started with (proctored attempts, ADR-024). */
  integrity_policy_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** Why the attempt waits for review when the reason is not an integrity score (ADR-029). */
  review_reason: ColumnType<string | null, string | null | undefined, string | null>;
  client_device: ColumnType<string | null, string | null | undefined, string | null>;
  client_ip: ColumnType<string | null, string | null | undefined, string | null>;
  client_user_agent: ColumnType<string | null, string | null | undefined, string | null>;
  randomization_seed: string;
  question_order: NullableJson<string[]>;
  draw: NullableJson<{ questionKeys: string[]; optionOrder: Record<string, string[]> }>;
  answers_json: NullableJson<Record<string, string[] | string>>;
  graded_by: ColumnType<string | null, string | null | undefined, string | null>;
  grader_notes: ColumnType<string | null, string | null | undefined, string | null>;
  /** "Returned" for Homework returned for changes (ADR-025). */
  result_note: ColumnType<string | null, string | null | undefined, string | null>;
  reviewed_at: NullableDt;
  reviewed_by: ColumnType<string | null, string | null | undefined, string | null>;
  /** A reviewer gave this voided attempt back: it does not count against the limit (Q7.3). */
  attempt_given_back: ColumnType<number, boolean | number | undefined, boolean | number>;
}

export type ReviewDecisionAction = 'APPROVE_PASS' | 'CONFIRM_FAIL' | 'VOID' | 'NOTE' | 'GRADE' | 'RETURN';

export interface ReviewDecisionsTable {
  id: string;
  tenant_id: string;
  attempt_id: string;
  action: ReviewDecisionAction;
  decided_by: string;
  decided_as: 'MANAGER' | 'LND';
  note: string;
  give_back: ColumnType<number, boolean | number | undefined, never>;
  status_before: string;
  status_after: string;
  previous_decision_id: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** Draft points the server suggested and final points a person gave, per rubric item (ADR-025). */
export interface AttemptRubricScoresTable {
  attempt_id: string;
  question_key: string;
  item_key: string;
  draft_points: number;
  final_points: ColumnType<number | null, number | null | undefined, number | null>;
  updated_at: UpdatedAt;
}

/** Homework hand-in files of an attempt (content_assets with role SUBMISSION). */
export interface AttemptFilesTable {
  id: string;
  tenant_id: string;
  attempt_id: string;
  asset_id: string;
  sort_order: number;
  created_at: CreatedAt;
}

export interface AttemptEventsTable {
  id: Generated<number>;
  attempt_id: string;
  sequence_no: number;
  event_type: string;
  occurred_at: ColumnType<Date, Date | string, never>;
  duration_ms: ColumnType<number | null, number | null | undefined, never>;
  payload: NullableJson<Record<string, unknown>>;
  prev_hash: ColumnType<string | null, string | null, never>;
  event_hash: ColumnType<string, string, never>;
}

export interface AssetProgressTable {
  enrollment_id: string;
  asset_id: string;
  seconds_credited: ColumnType<number, number | undefined, number>;
  units_seen: Json<Record<string, unknown>>;
  percent: ColumnType<number, number | undefined, number>;
  last_report_at: NullableDt;
  updated_at: UpdatedAt;
}

export interface FlashcardProgressTable {
  tenant_id: string;
  enrollment_id: string;
  card_key: string;
  box: ColumnType<number, number | undefined, number>;
  streak: ColumnType<number, number | undefined, number>;
  learned: ColumnType<number, boolean | number | undefined, boolean | number>;
  times_answered: ColumnType<number, number | undefined, number>;
  times_known: ColumnType<number, number | undefined, number>;
  last_answer: 'KNEW' | 'NOT_YET' | null;
  last_answered_at: NullableDt;
}

export interface FlashcardSessionsTable {
  id: string;
  tenant_id: string;
  enrollment_id: string;
  card_count: number;
  started_at: CreatedAt;
}

export interface GuidedStepProgressTable {
  tenant_id: string;
  enrollment_id: string;
  step_key: string;
  status: ColumnType<'IN_PROGRESS' | 'DONE', 'IN_PROGRESS' | 'DONE' | undefined, 'IN_PROGRESS' | 'DONE'>;
  completed_at: NullableDt;
  tries: ColumnType<number, number | undefined, number>;
  best_score: ColumnType<number | null, number | null | undefined, number | null>;
  reflection_text: string | null;
  updated_at: UpdatedAt;
}

export interface GuidedCheckpointTriesTable {
  id: string;
  tenant_id: string;
  enrollment_id: string;
  step_key: string;
  answers: Json<Record<string, string[]>>;
  score: number;
  passed: ColumnType<number, boolean | number, boolean | number>;
  wrong_keys: Json<string[]>;
  submitted_at: CreatedAt;
}

export interface IntegrityPoliciesTable {
  id: string;
  tenant_id: string;
  /** Versions per company (ADR-024); saving creates a new row. */
  version: ColumnType<number, number | undefined, never>;
  name: string;
  rules: Json<Record<string, unknown>>;
  /** The rules equal the spec 6.3 defaults. */
  is_default: ColumnType<number, boolean | number | undefined, boolean | number>;
  /** 1 on the company's current version, NULL on older ones. */
  is_current: ColumnType<number | null, 1 | null | undefined, 1 | null>;
  created_by: ColumnType<string | null, string | null | undefined, never>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

export interface DomainEventsTable {
  id: Generated<number>;
  tenant_id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  actor_id: string | null;
  occurred_at: CreatedAt;
  payload: Json<Record<string, unknown>>;
  published_at: NullableDt;
}

/** Queued, sent, failed and skipped emails (ADR-021). */
export interface EmailNotificationsTable {
  id: string;
  tenant_id: string;
  user_id: string;
  template: string;
  dedupe_key: string;
  data: Json<Record<string, unknown>>;
  status: ColumnType<'PENDING' | 'SENT' | 'FAILED' | 'SKIPPED', 'PENDING' | 'SENT' | 'FAILED' | 'SKIPPED' | undefined, 'PENDING' | 'SENT' | 'FAILED' | 'SKIPPED'>;
  skip_reason: ColumnType<string | null, string | null | undefined, string | null>;
  tries: ColumnType<number, number | undefined, number>;
  next_attempt_at: ColumnType<Date, Date | string | undefined, Date | string>;
  last_attempt_at: NullableDt;
  last_error: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: CreatedAt;
  sent_at: NullableDt;
}

export interface AuditLogsTable {
  id: Generated<number>;
  tenant_id: string;
  actor_id: string | null;
  actor_email: string | null;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  ip_address: string | null;
  user_agent: string | null;
  details: NullableJson<Record<string, unknown>>;
  created_at: CreatedAt;
}

export interface ResourceAllocationsTable {
  id: string;
  tenant_id: string;
  user_id: string;
  allocation_date: string;
  project_name: string;
  hours: number;
  /** 0: a marker (hold, or a project status that does not count) that leaves the time free (ADR-033). */
  counts_as_work: ColumnType<number, number | undefined, number>;
  note: ColumnType<string | null, string | null | undefined, string | null>;
  external_ref: ColumnType<string | null, string | null | undefined, string | null>;
  billable: ColumnType<number | null, number | null | undefined, number | null>;
  source: ColumnType<'MANUAL' | 'RESOURCE_SYNC', 'MANUAL' | 'RESOURCE_SYNC' | undefined, 'MANUAL' | 'RESOURCE_SYNC'>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface PublicHolidaysTable {
  id: string;
  tenant_id: string;
  holiday_date: string;
  name: string;
  source: ColumnType<'MANUAL' | 'RESOURCE_SYNC', 'MANUAL' | 'RESOURCE_SYNC' | undefined, 'MANUAL' | 'RESOURCE_SYNC'>;
  created_by: string | null;
  created_at: CreatedAt;
}

/** Leave from the tracker (ADR-033): approved FULL = no working hours, approved HALF = half; PENDING shown only. */
export interface UserAbsencesTable {
  id: string;
  tenant_id: string;
  user_id: string;
  absence_date: string;
  portion: 'FULL' | 'HALF';
  status: 'APPROVED' | 'PENDING';
  source: ColumnType<'RESOURCE_SYNC' | 'MANUAL', 'RESOURCE_SYNC' | 'MANUAL' | undefined, 'RESOURCE_SYNC' | 'MANUAL'>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export type TrackerRunKind = 'NEAR' | 'FULL' | 'MANUAL' | 'BACKFILL';
export type TrackerRunStatus = 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'BRAKED';

export interface TrackerSyncRunsTable {
  id: string;
  tenant_id: string;
  kind: ColumnType<TrackerRunKind, TrackerRunKind, never>;
  window_from: ColumnType<string, string, never>;
  window_to: ColumnType<string, string, never>;
  status: TrackerRunStatus;
  started_by: ColumnType<string | null, string | null, never>;
  started_at: ColumnType<Date, Date | string, never>;
  finished_at: NullableDt;
  counts: NullableJson<Record<string, number>>;
  problems: NullableJson<unknown[]>;
  holiday_comparison: NullableJson<unknown>;
  error_message: string | null;
  brake_kind: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface TrackerSyncFingerprintsTable {
  tenant_id: string;
  user_id: string;
  week_start: string;
  hash: string;
  synced_at: ColumnType<Date, Date | string, Date | string>;
}

export interface TrackerSyncStateTable {
  tenant_id: string;
  paused: ColumnType<number, number | undefined, number>;
  paused_at: NullableDt;
  holidays_adopted_at: NullableDt;
  key_refused_at: NullableDt;
  retry_after: NullableDt;
  brake_override_run_id: ColumnType<string | null, string | null | undefined, string | null>;
  brake_override_kind: ColumnType<string | null, string | null | undefined, string | null>;
  brake_override_until: NullableDt;
  backfill_next: ColumnType<string | null, string | null | undefined, string | null>;
  backfill_until: ColumnType<string | null, string | null | undefined, string | null>;
  backfill_failures: ColumnType<number, number | undefined, number>;
  last_success_at: NullableDt;
  last_run_id: ColumnType<string | null, string | null | undefined, string | null>;
  consecutive_failures: ColumnType<number, number | undefined, number>;
  updated_at: UpdatedAt;
}

export interface WorkPatternsTable {
  id: string;
  tenant_id: string;
  user_id: string;
  effective_from: string;
  mon_hours: number;
  tue_hours: number;
  wed_hours: number;
  thu_hours: number;
  fri_hours: number;
  created_by: string | null;
  created_at: CreatedAt;
}

/** Certificates (ADR-018): one per passed enrollment, with a signed payload. */
export interface CertificatesTable {
  id: string;
  tenant_id: string;
  user_id: string;
  course_id: string;
  course_version_id: string;
  enrollment_id: string;
  issued_at: ColumnType<Date, Date | string, Date | string>;
  expires_at: NullableDt;
  format: ColumnType<'INTERNAL_PDF' | 'OPEN_BADGE_V2' | 'OPEN_BADGE_V3', 'INTERNAL_PDF' | 'OPEN_BADGE_V2' | 'OPEN_BADGE_V3' | undefined, never>;
  credential_uuid: string;
  payload_json: Json<Record<string, unknown>>;
  signature_hash: string;
  signing_key_id: string;
  verification_url: string;
  revoked_at: NullableDt;
  revoked_by: ColumnType<string | null, string | null | undefined, string | null>;
  revoke_reason: ColumnType<string | null, string | null | undefined, string | null>;
}

export type PurgeJobStatus = 'PREVIEWED' | 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

/** Retention purges (ADR-022; table from 0001, run columns from 0015). One QUEUED or RUNNING job per company. */
export interface PurgeJobsTable {
  id: string;
  tenant_id: string;
  requested_by: string;
  data_class: string;
  cutoff_date: ColumnType<string, string, never>;
  dry_run_counts: Json<Record<string, unknown>>;
  archive_requested: ColumnType<number, boolean | number | undefined, never>;
  archive_storage_key: ColumnType<string | null, string | null | undefined, string | null>;
  archive_file_name: ColumnType<string | null, string | null | undefined, string | null>;
  archive_sha256: ColumnType<string | null, string | null | undefined, string | null>;
  archive_bytes: ColumnType<number | null, number | null | undefined, number | null>;
  confirmation_phrase: string;
  expected_row_count: ColumnType<number, number, never>;
  approx_bytes: ColumnType<number, number, never>;
  status: ColumnType<PurgeJobStatus, PurgeJobStatus, PurgeJobStatus>;
  deleted_row_count: ColumnType<number | null, number | null | undefined, number | null>;
  error_message: ColumnType<string | null, string | null | undefined, string | null>;
  started_at: NullableDt;
  heartbeat_at: NullableDt;
  completed_at: NullableDt;
  created_at: CreatedAt;
}

/** Google Directory sync runs (ADR-027). */
export interface DirectorySyncRunsTable {
  id: string;
  tenant_id: string;
  trigger_type: ColumnType<'MANUAL' | 'NIGHTLY', 'MANUAL' | 'NIGHTLY', never>;
  status: ColumnType<'PREVIEWED' | 'APPLIED' | 'FAILED' | 'REPLACED', 'PREVIEWED' | 'APPLIED' | 'FAILED' | 'REPLACED', 'PREVIEWED' | 'APPLIED' | 'FAILED' | 'REPLACED'>;
  started_by: string | null;
  started_at: ColumnType<Date, Date | string, never>;
  applied_by: string | null;
  applied_at: NullableDt;
  counts: NullableJson<Record<string, number>>;
  snapshot: NullableJson<unknown[]>;
  error_message: string | null;
}

/** API keys for other company systems (ADR-023). Only SHA-256 of the full key is stored. */
export interface ApiKeysTable {
  id: string;
  tenant_id: string;
  public_id: string;
  name: string;
  scopes: Json<string[]>;
  secret_sha256: string;
  expires_at: NullableDt;
  last_used_at: NullableDt;
  created_by: string;
  created_at: CreatedAt;
  revoked_at: NullableDt;
  revoked_by: ColumnType<string | null, string | null | undefined, string | null>;
}

/** Outbound webhook endpoints (table from 0001, made usable by 0016; ADR-023). */
export interface WebhookSubscriptionsTable {
  id: string;
  tenant_id: string;
  name: string;
  target_url: string;
  /** AES-256-GCM, see webhook-secret.ts. */
  secret_encrypted: string;
  event_types: Json<string[]>;
  is_active: ColumnType<number, boolean | number | undefined, boolean | number>;
  consecutive_failures: ColumnType<number, number | undefined, number>;
  disabled_at: NullableDt;
  disabled_reason: ColumnType<string | null, string | null | undefined, string | null>;
  created_by: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
  deleted_at: NullableDt;
}

export type WebhookDeliveryStatus = 'PENDING' | 'DELIVERED' | 'FAILED' | 'RETRYING';

/** One webhook send (with its retries) per event per endpoint, plus test sends (ADR-023). */
export interface WebhookDeliveriesTable {
  id: Generated<number>;
  tenant_id: string;
  subscription_id: string;
  domain_event_id: ColumnType<number | null, number | null | undefined, number | null>;
  event_type: string;
  body: string;
  is_test: ColumnType<number, boolean | number | undefined, boolean | number>;
  status: ColumnType<WebhookDeliveryStatus, WebhookDeliveryStatus | undefined, WebhookDeliveryStatus>;
  attempts: ColumnType<number, number | undefined, number>;
  last_status_code: ColumnType<number | null, number | null | undefined, number | null>;
  response_excerpt: ColumnType<string | null, string | null | undefined, string | null>;
  last_error: ColumnType<string | null, string | null | undefined, string | null>;
  next_retry_at: NullableDt;
  last_attempt_at: NullableDt;
  last_duration_ms: ColumnType<number | null, number | null | undefined, number | null>;
  delivered_at: NullableDt;
  created_at: CreatedAt;
}

export interface SchemaMigrationsTable {
  name: string;
  checksum: string;
  applied_at: CreatedAt;
}

export interface Database {
  tenants: TenantsTable;
  departments: DepartmentsTable;
  users: UsersTable;
  roles: RolesTable;
  user_roles: UserRolesTable;
  courses: CoursesTable;
  course_versions: CourseVersionsTable;
  course_drafts: CourseDraftsTable;
  course_version_assets: CourseVersionAssetsTable;
  content_assets: ContentAssetsTable;
  scorm_packages: ScormPackagesTable;
  scorm_runtime_state: ScormRuntimeStateTable;
  bundles: BundlesTable;
  bundle_items: BundleItemsTable;
  assignments: AssignmentsTable;
  learning_schedule_blocks: LearningScheduleBlocksTable;
  enrollments: EnrollmentsTable;
  question_bank_items: QuestionBankItemsTable;
  attempts: AttemptsTable;
  attempt_events: AttemptEventsTable;
  review_decisions: ReviewDecisionsTable;
  attempt_rubric_scores: AttemptRubricScoresTable;
  attempt_files: AttemptFilesTable;
  asset_progress: AssetProgressTable;
  flashcard_progress: FlashcardProgressTable;
  flashcard_sessions: FlashcardSessionsTable;
  guided_step_progress: GuidedStepProgressTable;
  guided_checkpoint_tries: GuidedCheckpointTriesTable;
  integrity_policies: IntegrityPoliciesTable;
  domain_events: DomainEventsTable;
  email_notifications: EmailNotificationsTable;
  audit_logs: AuditLogsTable;
  resource_allocations: ResourceAllocationsTable;
  public_holidays: PublicHolidaysTable;
  work_patterns: WorkPatternsTable;
  certificates: CertificatesTable;
  purge_jobs: PurgeJobsTable;
  api_keys: ApiKeysTable;
  webhook_subscriptions: WebhookSubscriptionsTable;
  webhook_deliveries: WebhookDeliveriesTable;
  directory_sync_runs: DirectorySyncRunsTable;
  user_absences: UserAbsencesTable;
  tracker_sync_runs: TrackerSyncRunsTable;
  tracker_sync_fingerprints: TrackerSyncFingerprintsTable;
  tracker_sync_state: TrackerSyncStateTable;
  schema_migrations: SchemaMigrationsTable;
}

export type User = Selectable<UsersTable>;
export type NewAuditLog = Insertable<AuditLogsTable>;
