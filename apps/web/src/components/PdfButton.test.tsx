import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PdfButton } from './PdfButton';
import { Toaster } from './ui/Toast';

const show = () =>
  render(
    <>
      <PdfButton path="/my/transcript/pdf" fallbackName="transcript.pdf">
        Download transcript
      </PdfButton>
      <Toaster />
    </>,
  );

describe('PdfButton', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('downloads the file under the name the server gives', async () => {
    const names: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => new Response('%PDF', { headers: { 'content-disposition': 'attachment; filename="training-transcript-nina.pdf"' } })));
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    show();
    await userEvent.click(screen.getByRole('button', { name: 'Download transcript' }));
    await vi.waitFor(() => expect(names).toEqual(['training-transcript-nina.pdf']));
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toBe('/api/v1/my/transcript/pdf');
    click.mockRestore();
  });

  it('says so when the download fails, and can be used again', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Person not found' } }), { status: 404, headers: { 'Content-Type': 'application/json' } })));
    show();
    const button = screen.getByRole('button', { name: 'Download transcript' });
    await userEvent.click(button);
    expect(await screen.findByText(/not found|Could not download/i)).toBeInTheDocument();
    expect(button).toBeEnabled();
  });
});
