import type { AssetKind } from '@skillforge/shared';
import { useQuery } from '@tanstack/react-query';
import { Download, FileText, TriangleAlert } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef } from 'react';
import { StateMessage } from '@/components/ui/StateMessage';
import { assetFileUrl, ensureFileSession, fetchAssetText } from './fileSession';

const PdfViewer = lazy(() => import('./PdfViewer').then((m) => ({ default: m.PdfViewer })));
const MarkdownView = lazy(() => import('./MarkdownView').then((m) => ({ default: m.MarkdownView })));

export interface ViewableAsset {
  id: string;
  name: string;
  kind: AssetKind;
}

/** Callbacks a course player uses to measure viewing (spec 5.5 point 7). Authors' previews pass none. */
export interface ViewerProgress {
  onPage?: (page: number, total: number) => void;
  onVideo?: (video: HTMLVideoElement | null) => void;
  /** Markdown scrolled to the end, an image shown, or a Word file downloaded. */
  onReachedEnd?: () => void;
}

/** Calls `onSeen` once the element scrolls into view (the end of a Markdown file). */
function EndMarker({ onSeen }: { onSeen?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const seen = useRef(onSeen);
  seen.current = onSeen;
  useEffect(() => {
    const el = ref.current;
    if (!el || !seen.current) return;
    if (typeof IntersectionObserver === 'undefined') {
      seen.current();
      return;
    }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) seen.current?.();
    });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return <div ref={ref} aria-hidden="true" className="h-px" />;
}

const loading = (name: string) => <div role="status" aria-label={`Loading ${name}`} className="skeleton h-72" />;
const failed = <StateMessage role="alert" icon={TriangleAlert} title="Could not open this file" body="Please try again in a moment." />;

/** The same viewer for authors (preview) and employees: PDF, video, image, Markdown, or a Word download. */
export function AssetViewer({ asset, progress }: { asset: ViewableAsset; progress?: ViewerProgress }) {
  const needsCookie = asset.kind !== 'PDF' && asset.kind !== 'MARKDOWN';
  const cookie = useQuery({
    queryKey: ['file-session'],
    queryFn: async () => {
      await ensureFileSession();
      return true;
    },
    enabled: needsCookie,
    staleTime: 30 * 60 * 1000,
  });
  const text = useQuery({
    queryKey: ['asset-text', asset.id],
    queryFn: ({ signal }) => fetchAssetText(asset.id, signal),
    enabled: asset.kind === 'MARKDOWN',
  });

  if (asset.kind === 'PDF') {
    return (
      <Suspense fallback={loading(asset.name)}>
        <PdfViewer assetId={asset.id} name={asset.name} onPage={progress?.onPage} />
      </Suspense>
    );
  }
  if (asset.kind === 'MARKDOWN') {
    if (text.isPending) return loading(asset.name);
    if (text.isError) return failed;
    return (
      <Suspense fallback={loading(asset.name)}>
        <MarkdownView text={text.data} />
        <EndMarker onSeen={progress?.onReachedEnd} />
      </Suspense>
    );
  }
  if (cookie.isPending) return loading(asset.name);
  if (cookie.isError) return failed;

  const src = assetFileUrl(asset.id);
  switch (asset.kind) {
    case 'MP4':
      return (
        <video ref={progress?.onVideo} controls preload="metadata" className="w-full rounded-md bg-black" aria-label={asset.name}>
          <source src={src} type="video/mp4" />
        </video>
      );
    case 'PNG':
    case 'JPEG':
    case 'WEBP':
      return <img src={src} alt={asset.name} onLoad={progress?.onReachedEnd} className="max-h-[70vh] w-full rounded-md object-contain" />;
    case 'DOCX':
      return (
        <StateMessage
          icon={FileText}
          title="Word files open on your computer"
          body="Browsers cannot show Word documents. Download it to read it."
          action={
            <a
              href={src}
              download={asset.name}
              onClick={progress?.onReachedEnd}
              className="inline-flex h-9 items-center gap-2 rounded-md border border-border-strong bg-surface px-4 text-base font-medium text-fg hover:bg-surface-hover"
            >
              <Download size={16} aria-hidden="true" /> Download {asset.name}
            </a>
          }
        />
      );
  }
}
