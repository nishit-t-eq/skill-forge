import type { Permission } from '@skillforge/shared';
import {
  Award,
  CalendarDays,
  ChartBar,
  ClipboardCheck,
  GraduationCap,
  LayoutGrid,
  Package,
  PenTool,
  Plug,
  ScrollText,
  ShieldCheck,
  Users,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  key: string;
  path: string;
  label: string;
  subtitle: string;
  icon: LucideIcon;
  permission: Permission;
  /** The page has its own sub-pages under this path. */
  nested?: boolean;
}

export const NAV_ITEMS: NavItem[] = [
  {
    key: 'matrix',
    path: '/matrix',
    label: 'Weekly Matrix Grid',
    subtitle: "View and manage your team's weekly learning & bench schedule at a glance",
    icon: LayoutGrid,
    permission: 'matrix:read',
  },
  {
    key: 'my-learning',
    path: '/my-learning',
    label: 'My Learning',
    subtitle: 'Your assigned bundles, due dates and progress',
    icon: GraduationCap,
    permission: 'learning:self',
    nested: true,
  },
  {
    key: 'assignments',
    path: '/assignments',
    label: 'Assignments & Bundles',
    subtitle: 'Track assignments and fix wrong ones: cancel, move, reassign or mark complete',
    icon: Package,
    permission: 'assignment:read',
  },
  {
    key: 'review',
    path: '/reviews',
    label: 'Review',
    subtitle: 'Flagged and voided exam attempts waiting for a decision',
    icon: ClipboardCheck,
    permission: 'review:read',
    nested: true,
  },
  {
    key: 'content',
    path: '/content',
    label: 'Content Studio',
    subtitle: 'Build, version and publish courses',
    icon: PenTool,
    permission: 'content:manage',
    nested: true,
  },
  {
    key: 'reports',
    path: '/reports',
    label: 'Reports & Exports',
    subtitle: 'Progress, bench use, course results, certificates and the audit log, with CSV and Excel downloads',
    icon: ChartBar,
    permission: 'report:read',
  },
  {
    key: 'certificates',
    path: '/certificates',
    label: 'Certificates',
    subtitle: 'Certificates issued when people pass courses: download, check and revoke',
    icon: Award,
    permission: 'certificate:register',
  },
  {
    key: 'holidays',
    path: '/holidays',
    label: 'Public Holidays',
    subtitle: 'Company holidays: no working hours, and no training is scheduled',
    icon: CalendarDays,
    permission: 'holiday:manage',
  },
  {
    key: 'users',
    path: '/people',
    label: 'People',
    subtitle: 'Add people, give roles, set working hours, and deactivate leavers',
    icon: Users,
    permission: 'user:manage',
  },
  {
    key: 'audit',
    path: '/audit',
    label: 'Audit Log',
    subtitle: 'Every change in the system: who, what, when and from where',
    icon: ScrollText,
    permission: 'audit:read',
  },
  {
    key: 'integrations',
    path: '/integrations',
    label: 'Integrations & Retention',
    subtitle: 'Email notifications and data retention',
    icon: Plug,
    permission: 'integration:manage',
  },
  {
    key: 'integrity-settings',
    path: '/settings/exam-integrity',
    label: 'Company Settings',
    subtitle: 'The company time zone, the rules that score proctored exams, and the minimum time for a SCORM pass',
    icon: ShieldCheck,
    permission: 'integrity:configure',
  },
];

export function visibleNavItems(permissions: readonly string[]): NavItem[] {
  return NAV_ITEMS.filter((item) => permissions.includes(item.permission));
}

/** Where a user lands after sign-in: Matrix for managers and admins, My Learning for employees. */
export function homePathFor(permissions: readonly string[]): string {
  return visibleNavItems(permissions)[0]?.path ?? '/no-access';
}
