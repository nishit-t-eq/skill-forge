import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { MyLearningPage } from './MyLearningPage';

describe('MyLearningPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('offers my own training transcript, also with nothing assigned now', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url);
        return url.endsWith('/pdf') ? new Response('{}', { status: 500 }) : new Response('[]', { headers: { 'Content-Type': 'application/json' } });
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <MyLearningPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Download transcript' }));
    await vi.waitFor(() => expect(urls).toContain('/api/v1/my/transcript/pdf'));
  });
});
