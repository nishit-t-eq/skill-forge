import type { PeoplePage, PersonListItem, UserListItem } from '@skillforge/shared';

/** Test helper: the People screen's page answer for a plain list of people. */
export function asPeoplePage(list: readonly UserListItem[]): PeoplePage {
  const items = list.map(
    (u): PersonListItem => ({
      id: u.id,
      email: u.email,
      fullName: u.fullName,
      jobTitle: u.jobTitle,
      department: u.department ? { id: `d-${u.department}`, name: u.department } : null,
      manager: u.managerName ? { id: `m-${u.managerName}`, fullName: u.managerName } : null,
      roles: ['EMPLOYEE'],
      status: u.status as PersonListItem['status'],
      passwordStatus: u.passwordStatus!,
      lastLoginAt: null,
      workHours: u.workHours,
    }),
  );
  return { items, total: items.length, page: 1, pageSize: 25 };
}
