import type { PeopleImportApplyResult, PeopleImportPreview, UserListItem } from '@skillforge/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Toaster } from '@/components/ui/Toast';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { PeoplePage } from './PeoplePage';
import { asPeoplePage } from './testPeople';

const people: UserListItem[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const preview = (over: Partial<PeopleImportPreview> = {}): PeopleImportPreview => ({
  fileName: 'people.csv',
  createMissing: false,
  previewToken: 'a'.repeat(64),
  counts: { total: 3, new: 1, update: 1, unchanged: 1, error: 0 },
  fileWarnings: ['The column "Notes" is not used and was ignored.'],
  newDepartments: [],
  newStacks: [],
  rows: [
    { line: 2, email: 'zara.ahmed@skillforge.test', fullName: 'ZARA AHMED', action: 'NEW', changes: [{ field: 'fullName', label: 'Name', from: null, to: 'ZARA AHMED' }], errors: [], warnings: [] },
    { line: 3, email: 'ravi@skillforge.test', fullName: 'RAVI KUMAR SHAH', action: 'UPDATE', changes: [{ field: 'jobTitle', label: 'Job title', from: 'Software Engineer', to: 'Senior Software Engineer' }], errors: [], warnings: [] },
    { line: 4, email: 'priya@skillforge.test', fullName: 'PRIYA MEHRA DESAI', action: 'UNCHANGED', changes: [], errors: [], warnings: [] },
  ],
  ...over,
});

const withError = preview({
  counts: { total: 2, new: 1, update: 0, unchanged: 0, error: 1 },
  rows: [
    preview().rows[0]!,
    { line: 3, email: 'someone@elsewhere.example', fullName: 'SOMEONE', action: 'ERROR', changes: [], errors: ['The email must end in @skillforge.test, the company\'s own domain.'], warnings: [] },
  ],
});

function Harness() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <PeoplePage />
      <Toaster />
    </QueryClientProvider>
  );
}

function setup(previewBody: PeopleImportPreview, applyResponse: () => Response = () => json({ fileName: 'people.csv', created: 1, updated: 1, unchanged: 1, departmentsCreated: [], stacksCreated: [] } satisfies PeopleImportApplyResult)) {
  const posts: { url: string; form: FormData }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts.push({ url, form: init.body as FormData });
        if (url.endsWith('/users/import/preview')) return json(previewBody);
        if (url.endsWith('/users/import/apply')) return applyResponse();
      }
      if (url.includes('/people')) return json(asPeoplePage(people));
      return json(people);
    }),
  );
  render(<Harness />);
  return posts;
}

async function chooseAndPreview(createMissing = false) {
  await userEvent.click(await screen.findByRole('button', { name: /Import from CSV/ }));
  const dialog = screen.getByRole('dialog', { name: 'Import people from a CSV file' });
  const file = new File(['email,full_name\nzara.ahmed@skillforge.test,ZARA AHMED\n'], 'people.csv', { type: 'text/csv' });
  await userEvent.upload(within(dialog).getByLabelText('CSV file'), file);
  if (createMissing) await userEvent.click(within(dialog).getByLabelText('Create missing departments and stacks'));
  await userEvent.click(within(dialog).getByRole('button', { name: 'Preview' }));
  return dialog;
}

describe('people import from a CSV file', () => {
  beforeEach(() => useAuthStore.getState().setSession('t', makeUser('LND_ADMIN')));
  afterEach(() => vi.unstubAllGlobals());

  it('is offered only to people who manage users', async () => {
    useAuthStore.getState().setSession('t', makeUser('MANAGER'));
    setup(preview());
    await screen.findByText('No one matches');
    expect(screen.queryByRole('button', { name: /Import from CSV/ })).not.toBeInTheDocument();
  });

  it('previews the file with counts and filters, then applies it', async () => {
    const posts = setup(preview());
    const dialog = await chooseAndPreview(true);
    expect(await within(dialog).findByText('Preview of people.csv')).toBeInTheDocument();
    expect(posts[0]!.form.get('createMissing')).toBe('true');
    expect((posts[0]!.form.get('file') as File).name).toBe('people.csv');
    expect(within(dialog).getByText('The column "Notes" is not used and was ignored.')).toBeInTheDocument();
    expect(within(dialog).getByText(/Software Engineer → Senior Software Engineer/)).toBeInTheDocument();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Updates (1)' }));
    expect(within(dialog).getByRole('button', { name: 'Updates (1)' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(dialog).queryByText('ZARA AHMED')).not.toBeInTheDocument();
    expect(within(dialog).getByText('RAVI KUMAR SHAH')).toBeInTheDocument();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Apply 2 changes' }));
    expect(await within(dialog).findByText('Import done')).toBeInTheDocument();
    // New people may have got a role from the role column: the summary does not call them all employees.
    expect(within(dialog).getByText(/new person added \(as employees, plus any role from the role column\)|new people added \(as employees, plus any role from the role column\)/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/added as employees$/)).not.toBeInTheDocument();
    const apply = posts.find((p) => p.url.endsWith('/apply'))!;
    expect(apply.form.get('previewToken')).toBe('a'.repeat(64));
    expect(apply.form.get('createMissing')).toBe('false');
    expect(await screen.findByText('Import done: 1 added, 1 updated.')).toBeInTheDocument();
  });

  it('says the role column can add roles, and that passwords never change', async () => {
    setup(preview());
    await userEvent.click(await screen.findByRole('button', { name: /Import from CSV/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/The optional role column can add a role, never take one away; passwords never change\./)).toBeInTheDocument();
    expect(within(dialog).queryByText(/roles and passwords never change/)).not.toBeInTheDocument();
  });

  it('keeps Apply off while rows have errors and starts on the errors', async () => {
    setup(withError);
    const dialog = await chooseAndPreview();
    expect(await within(dialog).findByText(/must end in @skillforge.test/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Errors (1)' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(dialog).getByRole('button', { name: /^Apply/ })).toBeDisabled();
    expect(within(dialog).getByText(/Fix the rows with errors/)).toBeInTheDocument();
  });

  it('refreshes the preview when something changed before applying', async () => {
    const posts = setup(preview(), () => json({ error: { code: 'IMPORT_CHANGED', message: 'Something changed since the preview.' } }, 409));
    const dialog = await chooseAndPreview();
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Apply 2 changes' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('it has been refreshed below');
    expect(posts.filter((p) => p.url.endsWith('/preview'))).toHaveLength(2);
  });

  it('refuses a file over 1 MB before uploading it', async () => {
    const posts = setup(preview());
    await userEvent.click(await screen.findByRole('button', { name: /Import from CSV/ }));
    const dialog = screen.getByRole('dialog');
    const big = new File(['x'.repeat(1024 * 1024 + 1)], 'big.csv', { type: 'text/csv' });
    await userEvent.upload(within(dialog).getByLabelText('CSV file'), big);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Preview' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('larger than 1 MB');
    expect(posts).toHaveLength(0);
  });
});
