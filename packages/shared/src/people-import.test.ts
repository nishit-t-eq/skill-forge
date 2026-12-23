import { describe, expect, it } from 'vitest';
import {
  countPeopleImport,
  parseCsv,
  PEOPLE_IMPORT_MAX_ROWS,
  peopleImportTemplateCsv,
  PeopleImportFileError,
  planPeopleImport,
  readPeopleImportFile,
  weeklyHoursToWeek,
  type PeopleImportContext,
  type PeopleImportExistingUser,
} from './people-import';

const user = (email: string, extra: Partial<PeopleImportExistingUser> = {}): PeopleImportExistingUser => ({
  id: `id-${email}`,
  email: `${email}@skillforge.test`,
  fullName: email.toUpperCase(),
  employeeCode: null,
  jobTitle: null,
  techStack: 'Engineering',
  department: 'Engineering',
  managerEmail: null,
  status: 'ACTIVE',
  week: [8, 8, 8, 8, 8],
  deleted: false,
  ...extra,
});

const ctx = (extra: Partial<PeopleImportContext> = {}): PeopleImportContext => ({
  primaryDomain: 'skillforge.test',
  createMissing: false,
  users: [
    user('boss', { employeeCode: 'E1' }),
    user('ravi', { employeeCode: 'E2', managerEmail: 'boss@skillforge.test', jobTitle: 'Engineer' }),
    user('parttime', { week: [8, 8, 8, 8, 0] }),
    user('gone', { status: 'OFFBOARDED' }),
    user('removed', { deleted: true }),
  ],
  departments: [
    { id: 'd1', name: 'Engineering' },
    { id: 'd2', name: 'Sales' },
  ],
  stacks: ['Engineering', 'Sales'],
  ...extra,
});

const HEADER = 'email,full_name,employee_code,job_title,tech_stack,department,manager_email,weekly_capacity_hours';
const plan = (lines: string[], c = ctx()) => planPeopleImport(readPeopleImportFile([HEADER, ...lines].join('\n')), c);

describe('CSV reading (ADR-020)', () => {
  it('handles quotes, commas and line breaks inside quotes, a byte order mark and Windows line endings', () => {
    const text = '\uFEFFa,b,c\r\n"x, y","say ""hi""","two\r\nlines"\r\n\r\nlast,,\r\n';
    expect(parseCsv(text)).toEqual([
      { line: 1, cells: ['a', 'b', 'c'] },
      { line: 2, cells: ['x, y', 'say "hi"', 'two\r\nlines'] },
      { line: 5, cells: ['last', '', ''] },
    ]);
  });

  it('reads a file without a final line break and old Mac line endings', () => {
    expect(parseCsv('a,b\rc,d')).toEqual([
      { line: 1, cells: ['a', 'b'] },
      { line: 2, cells: ['c', 'd'] },
    ]);
  });

  it('refuses a quote that is never closed', () => {
    expect(() => parseCsv('a,b\n"open,c\n')).toThrow(/line 2 is never closed/);
  });

  it('matches column names in any order and case, trims values and warns about unknown columns', () => {
    const file = readPeopleImportFile('Full Name, EMAIL ,Shoe Size\n  Jane Doe  , jane@skillforge.test ,42\n,,\n');
    expect(file.unknownColumns).toEqual(['Shoe Size']);
    expect(file.rows).toEqual([{ line: 2, values: { full_name: 'Jane Doe', email: 'jane@skillforge.test' }, errors: [] }]);
  });

  it('refuses a file without an email column, an empty file, a repeated column and too many rows', () => {
    expect(() => readPeopleImportFile('')).toThrow(PeopleImportFileError);
    expect(() => readPeopleImportFile('name\nJane')).toThrow(/must be "email"/);
    expect(() => readPeopleImportFile('email,Email\na@b.c,a@b.c')).toThrow(/appears twice/);
    expect(() => readPeopleImportFile('email\n')).toThrow(/no people/);
    const many = ['email', ...Array.from({ length: PEOPLE_IMPORT_MAX_ROWS + 1 }, (_, i) => `p${i}@skillforge.test`)].join('\n');
    expect(() => readPeopleImportFile(many)).toThrow(/at most 2000/);
  });

  it('flags a row with more values than columns', () => {
    const file = readPeopleImportFile('email,full_name\na@skillforge.test,A,extra');
    expect(file.rows[0]!.errors[0]).toMatch(/more values than/);
  });

  it('offers a template that reads back cleanly', () => {
    const file = readPeopleImportFile(peopleImportTemplateCsv('skillforge.test'));
    expect(file.unknownColumns).toEqual([]);
    expect(file.rows[0]!.values).toMatchObject({ email: 'jane.doe@skillforge.test', weekly_capacity_hours: '40' });
  });
});

describe('weekly hours onto the work pattern (ADR-009)', () => {
  it('maps totals that split into quarter hours, and refuses nonsense', () => {
    expect(weeklyHoursToWeek('40')).toEqual({ kind: 'ok', week: [8, 8, 8, 8, 8] });
    expect(weeklyHoursToWeek('37.5')).toEqual({ kind: 'ok', week: [7.5, 7.5, 7.5, 7.5, 7.5] });
    expect(weeklyHoursToWeek('21.25')).toEqual({ kind: 'ok', week: [4.25, 4.25, 4.25, 4.25, 4.25] });
    expect(weeklyHoursToWeek('39')).toEqual({ kind: 'uneven', total: 39 });
    expect(weeklyHoursToWeek('forty').kind).toBe('invalid');
    expect(weeklyHoursToWeek('0').kind).toBe('invalid');
    expect(weeklyHoursToWeek('61').kind).toBe('invalid');
  });
});

describe('planning an import (ADR-020)', () => {
  it('marks new, updated and unchanged people and lists the changed fields', () => {
    const p = plan([
      'new.person@SkillForge.test,NEW PERSON,E9,Analyst,Sales,Sales,boss@skillforge.test,20',
      'RAVI@skillforge.test,,,Senior Engineer,,,,',
      'boss@skillforge.test,BOSS,E1,,Engineering,Engineering,,40',
    ]);
    expect(p.rows.map((r) => r.action)).toEqual(['NEW', 'UPDATE', 'UNCHANGED']);
    expect(p.rows[0]!.email).toBe('new.person@skillforge.test');
    expect(p.rows[0]!.write).toMatchObject({ userId: null, fullName: 'NEW PERSON', department: 'Sales', managerEmail: 'boss@skillforge.test', week: [4, 4, 4, 4, 4] });
    expect(p.rows[1]!.changes).toEqual([{ field: 'jobTitle', label: 'Job title', from: 'Engineer', to: 'Senior Engineer' }]);
    expect(p.rows[1]!.write).toEqual({ userId: 'id-ravi', email: 'ravi@skillforge.test', jobTitle: 'Senior Engineer' });
    expect(countPeopleImport(p.rows)).toEqual({ total: 3, new: 1, update: 1, unchanged: 1, error: 0 });
  });

  it('keeps a flexible week when the weekly total is the same, and warns when the total cannot be split', () => {
    const p = plan(['parttime@skillforge.test,,,,,,,32', 'ravi@skillforge.test,,,,,,,39']);
    expect(p.rows[0]!.action).toBe('UNCHANGED');
    expect(p.rows[1]!.action).toBe('UNCHANGED');
    expect(p.rows[1]!.warnings[0]).toMatch(/cannot be split evenly/);
  });

  it('refuses bad emails, other domains, duplicates, deleted accounts and missing names', () => {
    const p = plan([
      'not-an-email,X,,,,,,',
      'jane@other.example,JANE,,,,,,',
      'dup@skillforge.test,DUP,,,,,,',
      'DUP@skillforge.test,DUP,,,,,,',
      'removed@skillforge.test,REMOVED,,,,,,',
      'nameless@skillforge.test,,,,,,,',
      ',NO EMAIL,,,,,,',
    ]);
    const errors = p.rows.map((r) => r.errors.join(' '));
    expect(p.rows.every((r) => r.action === 'ERROR')).toBe(true);
    expect(errors[0]).toMatch(/not a valid email/);
    expect(errors[1]).toMatch(/must end in @skillforge.test/);
    expect(errors[2]).toMatch(/more than once \(also on line 5\)/);
    expect(errors[3]).toMatch(/also on line 4/);
    expect(errors[4]).toMatch(/deleted account/);
    expect(errors[5]).toMatch(/Full name is needed/);
    expect(errors[6]).toMatch(/Email is missing/);
  });

  it('keeps employee codes unique, but allows two people to swap codes', () => {
    const clash = plan(['ravi@skillforge.test,,E1,,,,,', 'a@skillforge.test,A,E7,,,,,', 'b@skillforge.test,B,e7,,,,,']);
    expect(clash.rows[0]!.errors[0]).toBe('Employee code E1 already belongs to boss@skillforge.test.');
    expect(clash.rows[1]!.errors[0]).toBe('Employee code E7 is also used on line 4.');
    const swap = plan(['ravi@skillforge.test,,E1,,,,,', 'boss@skillforge.test,,E2,,,,,']);
    expect(swap.rows.map((r) => r.action)).toEqual(['UPDATE', 'UPDATE']);
  });

  it('refuses unknown departments and stacks unless the importer allows creating them', () => {
    const lines = ['ravi@skillforge.test,,,,Rust Developers,Platform,,'];
    const refused = plan(lines);
    expect(refused.rows[0]!.errors).toEqual([
      'There is no department called "Platform". Fix the name, or tick "Create missing departments and stacks".',
      'No one is in the tech stack "Rust Developers" yet. Fix the name, or tick "Create missing departments and stacks".',
    ]);
    const allowed = plan(lines, ctx({ createMissing: true }));
    expect(allowed.rows[0]!.action).toBe('UPDATE');
    expect(allowed.newDepartments).toEqual(['Platform']);
    expect(allowed.newStacks).toEqual(['Rust Developers']);
    expect(allowed.rows[0]!.changes.map((c) => c.to)).toEqual(['Platform (new)', 'Rust Developers (new)']);
  });

  it('matches departments and stacks without regard to case, using the stored spelling', () => {
    const p = plan(['ravi@skillforge.test,,,,sales,SALES,,']);
    expect(p.rows[0]!.write).toMatchObject({ department: 'Sales', techStack: 'Sales' });
  });

  it('checks managers: known, not themselves, not offboarded, no loops', () => {
    const p = plan([
      'a@skillforge.test,A,,,,,nobody@skillforge.test,',
      'b@skillforge.test,B,,,,,b@skillforge.test,',
      'c@skillforge.test,C,,,,,gone@skillforge.test,',
      'boss@skillforge.test,,,,,,ravi@skillforge.test,',
      'd@skillforge.test,D,,,,,e@skillforge.test,',
      'e@skillforge.test,E,,,,,ravi@skillforge.test,',
    ]);
    expect(p.rows[0]!.errors[0]).toMatch(/not in the file or in SkillForge/);
    expect(p.rows[1]!.errors[0]).toMatch(/cannot be their own manager/);
    expect(p.rows[2]!.errors[0]).toMatch(/has left the company/);
    expect(p.rows[3]!.errors[0]).toBe('The manager chain loops back to this person: boss@skillforge.test → ravi@skillforge.test → boss@skillforge.test.');
    // A manager who is new in the same file is fine.
    expect(p.rows[4]!.action).toBe('NEW');
    expect(p.rows[5]!.action).toBe('NEW');
  });

  it('updates an offboarded person but warns that their status stays', () => {
    const p = plan(['gone@skillforge.test,,,New Title,,,,']);
    expect(p.rows[0]!.action).toBe('UPDATE');
    expect(p.rows[0]!.warnings[0]).toMatch(/offboarded/);
  });
});

describe('the optional role column (ADR-030)', () => {
  const RH = 'email,full_name,role';
  const rolePlan = (lines: string[], extra: Partial<PeopleImportContext> = {}) =>
    planPeopleImport(
      readPeopleImportFile([RH, ...lines].join('\n')),
      ctx({ grantableRoles: ['MANAGER', 'EMPLOYEE'], actorEmail: 'boss@skillforge.test', ...extra }),
    );

  it('treats blank and EMPLOYEE as the default, and adds MANAGER for new and existing people', () => {
    const p = rolePlan(['new.one@skillforge.test,NEW ONE,', 'new.two@skillforge.test,NEW TWO,employee', 'new.three@skillforge.test,NEW THREE,Manager', 'ravi@skillforge.test,,MANAGER']);
    expect(p.rows.map((r) => r.action)).toEqual(['NEW', 'NEW', 'NEW', 'UPDATE']);
    expect(p.rows[0]!.write!.role).toBeUndefined();
    expect(p.rows[1]!.write!.role).toBeUndefined();
    expect(p.rows[2]!.write!.role).toBe('MANAGER');
    expect(p.rows[3]!.changes).toEqual([{ field: 'role', label: 'Roles', from: 'Employee', to: 'Manager, Employee' }]);
  });

  it('accepts role names as well as codes', () => {
    const p = rolePlan(['new.one@skillforge.test,NEW ONE,L&D Admin', 'new.two@skillforge.test,NEW TWO,super-admin'], { grantableRoles: ['SUPER_ADMIN', 'LND_ADMIN', 'MANAGER', 'EMPLOYEE', 'AUDITOR'] });
    expect(p.rows.map((r) => r.write?.role)).toEqual(['LND_ADMIN', 'SUPER_ADMIN']);
  });

  it('refuses roles the importer may not give, unknown roles, own roles and people who left', () => {
    const p = rolePlan([
      'new.one@skillforge.test,NEW ONE,SUPER_ADMIN',
      'new.two@skillforge.test,NEW TWO,Auditor',
      'new.three@skillforge.test,NEW THREE,Boss',
      'boss@skillforge.test,,MANAGER',
      'gone@skillforge.test,,MANAGER',
    ]);
    expect(p.rows.map((r) => r.action)).toEqual(['ERROR', 'ERROR', 'ERROR', 'ERROR', 'ERROR']);
    expect(p.rows[0]!.errors[0]).toBe('Only a Super Admin can give the Super Admin role.');
    expect(p.rows[1]!.errors[0]).toBe('Only a Super Admin can give the Auditor role.');
    expect(p.rows[2]!.errors[0]).toMatch(/Role "Boss" is not known/);
    expect(p.rows[3]!.errors[0]).toBe('You cannot change your own roles.');
    expect(p.rows[4]!.errors[0]).toMatch(/Reactivate them/);
  });

  it('changes nothing when the person already holds the role', () => {
    const p = rolePlan(['ravi@skillforge.test,,MANAGER'], { users: [user('ravi', { roles: ['EMPLOYEE', 'MANAGER'] })] });
    expect(p.rows[0]!.action).toBe('UNCHANGED');
  });

  it('without the importer rights given, only EMPLOYEE is accepted', () => {
    const p = planPeopleImport(readPeopleImportFile([RH, 'new.one@skillforge.test,NEW ONE,MANAGER'].join('\n')), ctx());
    expect(p.rows[0]!.errors[0]).toBe('Only a Super Admin can give the Manager role.');
  });
});

describe('people the importer cannot change (ADR-030, security review L4)', () => {
  const LND: PeopleImportContext['grantableRoles'] = ['MANAGER', 'EMPLOYEE'];
  const ALL: PeopleImportContext['grantableRoles'] = ['SUPER_ADMIN', 'LND_ADMIN', 'MANAGER', 'EMPLOYEE', 'AUDITOR'];
  const people = [
    user('boss', { employeeCode: 'E1', roles: ['SUPER_ADMIN', 'EMPLOYEE'] }),
    user('peer', { roles: ['LND_ADMIN', 'EMPLOYEE'] }),
    user('auditor', { roles: ['AUDITOR', 'EMPLOYEE'] }),
    user('mgr', { roles: ['MANAGER', 'EMPLOYEE'] }),
    user('ravi', { roles: ['EMPLOYEE'] }),
  ];

  it('refuses any change to a Super Admin, an L&D Admin or an Auditor for an L&D Admin, with the reason', () => {
    const p = plan(
      [
        'boss@skillforge.test,,,,,,mgr@skillforge.test,',
        'peer@skillforge.test,,,Lead,,,,',
        'auditor@skillforge.test,AUDITOR X,,,,,,',
        'mgr@skillforge.test,,,Team lead,,,,',
        'ravi@skillforge.test,RAVI K,,,,,,',
      ],
      ctx({ users: people, grantableRoles: LND }),
    );
    expect(p.rows.map((r) => r.action)).toEqual(['ERROR', 'ERROR', 'ERROR', 'UPDATE', 'UPDATE']);
    expect(p.rows[0]!.errors[0]).toMatch(/^Only a Super Admin can change a person who is Super Admin\./);
    expect(p.rows[1]!.errors[0]).toMatch(/^Only a Super Admin can change a person who is L&D Admin\./);
    expect(p.rows[2]!.errors[0]).toMatch(/^Only a Super Admin can change a person who is Auditor\./);
  });

  it('lets an unchanged row of a protected person through, and lets a Super Admin change anyone', () => {
    const unchanged = plan(['boss@skillforge.test,,,,,,,'], ctx({ users: people, grantableRoles: LND }));
    expect(unchanged.rows[0]!.action).toBe('UNCHANGED');
    const bySuper = plan(['boss@skillforge.test,,,CEO,,,,', 'peer@skillforge.test,,,Lead,,,,'], ctx({ users: people, grantableRoles: ALL }));
    expect(bySuper.rows.map((r) => r.action)).toEqual(['UPDATE', 'UPDATE']);
  });
});
