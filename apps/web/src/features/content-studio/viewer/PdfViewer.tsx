import { ChevronLeft, ChevronRight, TriangleAlert } from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { StateMessage } from '@/components/ui/StateMessage';
import { useAuthStore } from '@/lib/authStore';
import { assetFileUrl } from './fileSession';

async function loadPdf(id: string): Promise<PDFDocumentProxy> {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();
  const token = useAuthStore.getState().accessToken;
  return pdfjs.getDocument({
    url: assetFileUrl(id),
    httpHeaders: token ? { Authorization: `Bearer ${token}` } : undefined,
    withCredentials: true,
  }).promise;
}

/** Shows a PDF one page at a time with pdf.js, so reading progress can be measured page by page later. */
export function PdfViewer({ assetId, name, onPage }: { assetId: string; name: string; onPage?: (page: number, total: number) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    let loaded: PDFDocumentProxy | null = null;
    setDoc(null);
    setPage(1);
    setFailed(false);
    loadPdf(assetId).then(
      (d) => {
        loaded = d;
        if (alive) setDoc(d);
        else void d.destroy();
      },
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
      void loaded?.destroy();
    };
  }, [assetId]);

  useEffect(() => {
    if (!doc || !canvasRef.current) return;
    let cancelled = false;
    let task: { cancel: () => void } | null = null;
    void doc.getPage(page).then((p) => {
      if (cancelled || !canvasRef.current) return;
      const canvas = canvasRef.current;
      const width = canvas.parentElement?.clientWidth ?? 640;
      const base = p.getViewport({ scale: 1 });
      const ratio = window.devicePixelRatio || 1;
      const viewport = p.getViewport({ scale: (width / base.width) * ratio });
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      canvas.style.width = `${viewport.width / ratio}px`;
      canvas.style.height = `${viewport.height / ratio}px`;
      const render = p.render({ canvas, viewport });
      task = render;
      render.promise.then(() => onPage?.(page, doc.numPages)).catch(() => undefined);
    });
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [doc, page, onPage]);

  if (failed) return <StateMessage role="alert" icon={TriangleAlert} title="Could not open this PDF" body="Please try again in a moment." />;
  if (!doc) return <div role="status" aria-label={`Loading ${name}`} className="skeleton h-96" />;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <Button size="sm" variant="ghost" aria-label="Previous page" disabled={page <= 1} onClick={() => setPage((n) => n - 1)}>
          <ChevronLeft size={16} aria-hidden="true" />
        </Button>
        <span className="text-sm text-fg-secondary" aria-live="polite">
          Page {page} of {doc.numPages}
        </span>
        <Button size="sm" variant="ghost" aria-label="Next page" disabled={page >= doc.numPages} onClick={() => setPage((n) => n + 1)}>
          <ChevronRight size={16} aria-hidden="true" />
        </Button>
      </div>
      <div className="overflow-hidden rounded-md border border-border-subtle bg-surface-subtle">
        <canvas ref={canvasRef} role="img" aria-label={`${name}, page ${page} of ${doc.numPages}`} />
      </div>
    </div>
  );
}
