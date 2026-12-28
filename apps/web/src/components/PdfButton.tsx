import { FileDown } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { ApiError, downloadFile } from '@/lib/apiClient';
import { Button, type ButtonProps } from './ui/Button';
import { toast } from './ui/Toast';

export interface PdfButtonProps extends Pick<ButtonProps, 'size' | 'variant' | 'className'> {
  /** API path of the PDF. */
  path: string;
  /** Used when the server sends no file name. */
  fallbackName: string;
  children: ReactNode;
}

/** Downloads one PDF from the API and says so when that fails. */
export function PdfButton({ path, fallbackName, children, ...button }: PdfButtonProps) {
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    try {
      await downloadFile(path, fallbackName);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Could not download the PDF. Please try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button {...button} onClick={() => void download()} disabled={busy} aria-busy={busy}>
      <FileDown size={14} aria-hidden="true" /> {children}
    </Button>
  );
}
