import { describe, expect, it } from 'vitest';
import {
  autoApplyAllowed,
  countDirectorySync,
  departmentForOrgUnit,
  directoryPersonFromGoogle,
  inOrgUnits,
  normalizeOrgUnitPath,
  parseOrgUnitList,
  planDirectorySync,
  type DirectoryPerson,
  type DirectorySyncContext,
  type DirectorySyncExistingUser,
} from './directory-sync';

const D = 'skillforge.test';

const user = (local: string, extra: Partial<DirectorySyncExistingUser> = {}): DirectorySyncExistingUser => ({
  id: `id-${local}`,
  email: `${local}@${D}`,
  fullName: local.toUpperCase(),
  employeeCode: null,
  jobTitle: null,
  techStack: null,
  department: null,
  managerEmail: null,
  status: 'ACTIVE',
  deleted: false,
  googleSub: null,
  superAdmin: false,
  ...extra,
});

const person = (local: string, extra: Partial<DirectoryPerson> = {}): DirectoryPerson => ({
  googleId: `g-${local}`,
  email: `${local}@${D}`,
  fullName: local.toUpperCase(),
  orgUnitPath: '/Engineering',
  jobTitle: null,
  managerEmail: null,
  suspended: false,
  ...extra,
});

const ctx = (extra: Partial<DirectorySyncContext> = {}): DirectorySyncContext => ({
  primaryDomain: D,
  orgUnits: [],
  offboardMissing: false,
  users: [],
  departments: [
    { id: 'd-eng', name: 'Engineering', orgUnitPath: '/Engineering' },
    { id: 'd-sales', name: 'Sales', orgUnitPath: null },
  ],
  ...extra,
});

describe('reading Google directory users', () => {
  it('takes the name, title, org unit and manager from custom schema first', () => {
    const p = directoryPersonFromGoogle({
      id: '1001',
      primaryEmail: 'Ada.Lane@skillforge.test',
      name: { fullName: 'Ada Lane' },
      orgUnitPath: '/Engineering/QA/',
      organizations: [{ title: 'Old' }, { title: 'QA Lead', primary: true }],
      relations: [{ type: 'manager', value: 'rel@skillforge.test' }],
      customSchemas: { SkillForge: { managerEmail: 'Boss@skillforge.test' } },
    });
    expect(p).toEqual({
      googleId: '1001',
      email: 'ada.lane@skillforge.test',
      fullName: 'Ada Lane',
      orgUnitPath: '/Engineering/QA',
      jobTitle: 'QA Lead',
      managerEmail: 'boss@skillforge.test',
      suspended: false,
    });
  });

  it('falls back to the manager relation, given and family name, and marks suspended or archived', () => {
    const p = directoryPersonFromGoogle({
      id: '7',
      primaryEmail: 'x@skillforge.test',
      name: { givenName: 'Xen', familyName: 'Ito' },
      relations: [{ type: 'manager', value: 'm@skillforge.test' }],
      archived: true,
    });
    expect(p).toMatchObject({ fullName: 'Xen Ito', managerEmail: 'm@skillforge.test', orgUnitPath: '/', suspended: true, jobTitle: null });
  });

  it('ignores entries without an id or email', () => {
    expect(directoryPersonFromGoogle({ primaryEmail: 'a@b.c' })).toBeNull();
    expect(directoryPersonFromGoogle('nonsense')).toBeNull();
  });
});

describe('org units', () => {
  it('normalizes paths and reads the settings list', () => {
    expect(normalizeOrgUnitPath('Engineering//QA/')).toBe('/Engineering/QA');
    expect(parseOrgUnitList(' /Engineering, Sales/ ,,/Engineering')).toEqual(['/Engineering', '/Sales']);
    expect(parseOrgUnitList(undefined)).toEqual([]);
  });

  it('includes sub-units and ignores letter case', () => {
    expect(inOrgUnits('/Engineering/QA', ['/engineering'])).toBe(true);
    expect(inOrgUnits('/EngineeringOps', ['/Engineering'])).toBe(false);
    expect(inOrgUnits('/Sales', [])).toBe(true);
    expect(inOrgUnits('/Sales', ['/'])).toBe(true);
  });

  it('maps an org unit to the department of the nearest linked unit above it', () => {
    const depts = [
      { id: 'a', name: 'Engineering', orgUnitPath: '/Engineering' },
      { id: 'b', name: 'QA', orgUnitPath: '/Engineering/QA' },
    ];
    expect(departmentForOrgUnit('/Engineering/QA/Manual', depts)?.id).toBe('b');
    expect(departmentForOrgUnit('/Engineering/Web', depts)?.id).toBe('a');
    expect(departmentForOrgUnit('/Sales', depts)).toBeNull();
  });
});

describe('planning a directory sync', () => {
  it('adds new people, updates changed ones, links Google accounts and maps departments', () => {
    const plan = planDirectorySync(
      [
        person('ada', { jobTitle: 'QA Lead', managerEmail: `boss@${D}` }),
        person('boss', { orgUnitPath: '/Sales' }),
        person('carl', { googleId: 'g-carl' }),
      ],
      ctx({ users: [user('boss', { fullName: 'BOSS' }), user('carl', { department: 'Engineering', googleSub: 'g-carl' })] }),
    );
    const ada = plan.rows.find((r) => r.email === `ada@${D}`)!;
    expect(ada.action).toBe('NEW');
    expect(ada.write).toMatchObject({ department: 'Engineering', managerEmail: `boss@${D}`, jobTitle: 'QA Lead', googleSub: 'g-ada' });
    const boss = plan.rows.find((r) => r.email === `boss@${D}`)!;
    expect(boss.action).toBe('UPDATE');
    expect(boss.changes).toEqual([{ field: 'googleAccount', label: 'Google account', from: null, to: 'Linked' }]);
    expect(plan.rows.find((r) => r.email === `carl@${D}`)!.action).toBe('UNCHANGED');
    expect(plan.unlinkedOrgUnits).toEqual([{ orgUnitPath: '/Sales', people: 1 }]);
  });

  it('skips a row with an error but syncs everyone else', () => {
    const plan = planDirectorySync([person('ok'), person('bad', { email: 'bad@elsewhere.example' })], ctx());
    expect(plan.rows.map((r) => [r.email, r.action])).toEqual([
      ['bad@elsewhere.example', 'ERROR'],
      [`ok@${D}`, 'NEW'],
    ]);
    expect(plan.rows[0]!.errors[0]).toMatch(/must end in @skillforge.test/);
    expect(countDirectorySync(plan)).toMatchObject({ total: 2, new: 1, error: 1 });
  });

  it('leaves out a manager it cannot use instead of skipping the person', () => {
    const plan = planDirectorySync(
      [person('a', { managerEmail: `ghost@${D}` }), person('b', { managerEmail: `b@${D}` })],
      ctx(),
    );
    expect(plan.rows.every((r) => r.action === 'NEW')).toBe(true);
    expect(plan.rows[0]!.warnings.join(' ')).toMatch(/ghost@skillforge.test.*left as it is/);
    expect(plan.rows[1]!.warnings.join(' ')).toMatch(/own manager/);
  });

  it('drops the manager when the manager row itself is skipped', () => {
    const plan = planDirectorySync(
      [person('a', { managerEmail: `m@${D}` }), person('m', { fullName: 'x'.repeat(10), googleId: 'g-taken' })],
      ctx({ users: [user('m', { deleted: true })] }),
    );
    expect(plan.rows.find((r) => r.email === `m@${D}`)!.action).toBe('ERROR');
    const a = plan.rows.find((r) => r.email === `a@${D}`)!;
    expect(a.action).toBe('NEW');
    expect(a.write?.managerEmail).toBeUndefined();
  });

  it('never changes a different Google link and never takes one used by someone else', () => {
    const plan = planDirectorySync(
      [person('a', { googleId: 'g-1' }), person('b', { googleId: 'g-2' })],
      ctx({ users: [user('a', { googleSub: 'g-other' }), user('c', { googleSub: 'g-2' })] }),
    );
    expect(plan.rows[0]!.warnings.join(' ')).toMatch(/different Google account/);
    expect(plan.rows[1]!.write?.googleSub).toBeUndefined();
    expect(plan.rows[1]!.warnings.join(' ')).toMatch(/already linked to c@/);
  });

  it('only syncs the chosen org units, but people outside them are not leavers', () => {
    const plan = planDirectorySync([person('in'), person('out', { orgUnitPath: '/Sales' })], ctx({ orgUnits: ['/Engineering'], users: [user('out')] }));
    expect(plan.rows.map((r) => r.email)).toEqual([`in@${D}`]);
    expect(plan.leavers).toEqual([]);
  });

  it('lists leavers; offboards them only when the setting is on, never a Super Admin', () => {
    const users = [user('gone'), user('susp'), user('boss', { superAdmin: true }), user('left', { status: 'OFFBOARDED' }), user('ext', { email: 'ext@partner.example' })];
    const people = [person('susp', { suspended: true })];
    const off = planDirectorySync(people, ctx({ users }));
    expect(off.leavers.map((l) => [l.email.split('@')[0], l.reason, l.action])).toEqual([
      ['boss', 'NOT_IN_DIRECTORY', 'PROTECTED'],
      ['gone', 'NOT_IN_DIRECTORY', 'LIST_ONLY'],
      ['susp', 'SUSPENDED_IN_GOOGLE', 'LIST_ONLY'],
    ]);
    const on = planDirectorySync(people, ctx({ users, offboardMissing: true }));
    expect(on.leavers.map((l) => l.action)).toEqual(['PROTECTED', 'OFFBOARD', 'OFFBOARD']);
    expect(countDirectorySync(on)).toMatchObject({ missing: 3, offboard: 2 });
  });

  it('holds automatic apply when it would offboard more than a quarter of active people', () => {
    const counts = { total: 0, new: 0, update: 0, unchanged: 0, error: 0, missing: 3, offboard: 3 };
    expect(autoApplyAllowed(counts, 12)).toBe(true);
    expect(autoApplyAllowed(counts, 11)).toBe(false);
    expect(autoApplyAllowed({ ...counts, offboard: 0 }, 0)).toBe(true);
  });
});
