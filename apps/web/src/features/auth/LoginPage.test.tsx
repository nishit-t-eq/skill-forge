import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { useAuthStore } from '@/lib/authStore';
import { makeUser } from '@/test/session';
import { LoginPage } from './LoginPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const session = { accessToken: 'token-1', user: makeUser('EMPLOYEE', { email: 'ravi@skillforge.test' }) };

function Harness() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/login']}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/" element={<p>Home page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function setup(config: Record<string, boolean>, handle: (url: string, body: Record<string, string>) => Response) {
  const calls: { url: string; body: Record<string, string> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/config')) return json(config);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, string>) : {};
      calls.push({ url, body });
      return handle(url, body);
    }),
  );
  render(<Harness />);
  return calls;
}

async function signIn(password: string) {
  await userEvent.type(await screen.findByLabelText('Work email'), 'ravi@skillforge.test');
  await userEvent.type(screen.getByLabelText('Password'), password);
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('LoginPage password sign-in', () => {
  beforeEach(() => useAuthStore.getState().clear());
  afterEach(() => vi.unstubAllGlobals());

  it('shows the password form below Google when both are on', async () => {
    setup({ googleEnabled: true, devLoginEnabled: false, passwordLoginEnabled: true }, () => json({}));
    expect(await screen.findByRole('link', { name: 'Sign in with Google' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Or sign in with a password' })).toBeInTheDocument();
  });

  it('hides the password form when it is turned off', async () => {
    setup({ googleEnabled: true, devLoginEnabled: false, passwordLoginEnabled: false }, () => json({}));
    await screen.findByRole('link', { name: 'Sign in with Google' });
    expect(screen.queryByLabelText('Work email')).not.toBeInTheDocument();
  });

  it('signs in with a password', async () => {
    const calls = setup({ googleEnabled: false, devLoginEnabled: false, passwordLoginEnabled: true }, () => json(session));
    await signIn('river lantern copper ninety');
    expect(await screen.findByText('Home page')).toBeInTheDocument();
    expect(calls[0]).toEqual({ url: '/api/v1/auth/password-login', body: { email: 'ravi@skillforge.test', password: 'river lantern copper ninety' } });
    expect(useAuthStore.getState().accessToken).toBe('token-1');
  });

  it('shows the server message for a wrong password', async () => {
    setup({ googleEnabled: false, devLoginEnabled: false, passwordLoginEnabled: true }, () =>
      json({ error: { code: 'WRONG_CREDENTIALS', message: 'The email or password is wrong.' } }, 401),
    );
    await signIn('not the password');
    expect(await screen.findByRole('alert')).toHaveTextContent('The email or password is wrong.');
  });

  it('asks for a new password after a temporary one, then signs in', async () => {
    const calls = setup({ googleEnabled: false, devLoginEnabled: false, passwordLoginEnabled: true }, (url) =>
      url.endsWith('/password-login')
        ? json({ passwordChangeRequired: true, changeToken: 'change-token-abcdefghijklmnop', email: 'ravi@skillforge.test' })
        : json(session),
    );
    await signIn('Abcd-efgh-jkmn-pqrs');
    expect(await screen.findByRole('heading', { name: 'Choose your own password' })).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save and sign in' });

    await userEvent.type(screen.getByLabelText('New password'), 'short');
    expect(screen.getByText('Use at least 12 characters.')).toBeInTheDocument();
    expect(save).toBeDisabled();

    await userEvent.clear(screen.getByLabelText('New password'));
    await userEvent.type(screen.getByLabelText('New password'), 'maple orbit violet harbour');
    await userEvent.type(screen.getByLabelText('Type it again'), 'maple orbit violet harbou');
    expect(screen.getByText('The two passwords do not match.')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Type it again'), 'r');
    await userEvent.click(save);

    expect(await screen.findByText('Home page')).toBeInTheDocument();
    expect(calls[1]).toEqual({
      url: '/api/v1/auth/password/first',
      body: { changeToken: 'change-token-abcdefghijklmnop', newPassword: 'maple orbit violet harbour' },
    });
  });
});
