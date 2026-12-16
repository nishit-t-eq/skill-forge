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

export type AssetRole = 'PRIMARY_CONTENT' | 'SUPPLEMENTAL' | 'SCORM_ZIP' | 'VIDEO' | 'PDF' | 'DOC' | 'IMAGE';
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
  created_at: CreatedAt;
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
  started_at: NullableDt;
  completed_at: NullableDt;
}

export interface IntegrityPoliciesTable {
  id: string;
  tenant_id: string;
  name: string;
  rules: Json<Record<string, unknown>>;
  is_default: ColumnType<number, boolean | number | undefined, boolean | number>;
  created_at: CreatedAt;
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
  source: ColumnType<'MANUAL' | 'RESOURCE_SYNC', 'MANUAL' | 'RESOURCE_SYNC' | undefined, 'MANUAL' | 'RESOURCE_SYNC'>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface PublicHolidaysTable {
  id: string;
  tenant_id: string;
  holiday_date: string;
  name: string;
  created_by: string | null;
  created_at: CreatedAt;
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
  bundles: BundlesTable;
  bundle_items: BundleItemsTable;
  assignments: AssignmentsTable;
  learning_schedule_blocks: LearningScheduleBlocksTable;
  enrollments: EnrollmentsTable;
  integrity_policies: IntegrityPoliciesTable;
  domain_events: DomainEventsTable;
  audit_logs: AuditLogsTable;
  resource_allocations: ResourceAllocationsTable;
  public_holidays: PublicHolidaysTable;
  work_patterns: WorkPatternsTable;
  schema_migrations: SchemaMigrationsTable;
}

export type User = Selectable<UsersTable>;
export type NewAuditLog = Insertable<AuditLogsTable>;
