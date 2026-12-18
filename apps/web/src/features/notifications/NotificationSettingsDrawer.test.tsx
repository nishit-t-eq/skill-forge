import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Toaster } from '@/components/ui/Toast';
import { NotificationSettingsDrawer } from './NotificationSettingsDrawer';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function Harness() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={client}>
      <NotificationSettingsDrawer open onClose={() => undefined} />
      <Toaster />
    </QueryClientProvider>
  );
}

describe('NotificationSettingsDrawer', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('turns training emails off and says so', async () => {
    const puts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { emailTraining: boolean };
          puts.push(body);
          return json({ ...body, emailEnabled: true });
        }
        return json({ emailTraining: true, emailEnabled: true });
      }),
    );
    render(<Harness />);
    const box = await screen.findByRole('checkbox', { name: /Email me about my training/ });
    expect(box).toBeChecked();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await userEvent.click(box);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('You will not get emails about your training.')).toBeInTheDocument();
    expect(puts).toEqual([{ emailTraining: false }]);
  });

  it('tells the person when email is not set up on the server', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ emailTraining: true, emailEnabled: false })));
    render(<Harness />);
    expect(await screen.findByText(/Email is not set up on this server yet/)).toBeInTheDocument();
  });
});
