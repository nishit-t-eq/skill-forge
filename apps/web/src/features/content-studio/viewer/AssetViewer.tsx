import type { AssetKind } from '@skillforge/shared';
import { useQuery } from '@tanstack/react-query';
import { Download, FileText, TriangleAlert } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { StateMessage } from '@/components/ui/StateMessage';
import { assetFileUrl, ensureFileSession, fetchAssetText } from './fileSession';

const PdfViewer = lazy(() => import('./PdfViewer').then((m) => ({ default: m.PdfViewer })));
const MarkdownView = lazy(() => import('./MarkdownView').then((m) => ({ default: m.MarkdownView })));

export interface ViewableAsset {
  id: string;
  name: string;
  kind: AssetKind;
}

const loading = (name: string) => <div role="status" aria-label={`Loading ${name}`} className="skeleton h-72" />;
const failed = <StateMessage role="alert" icon={TriangleAlert} title="Could not open this file" body="Please try again in a moment." />;

/** The same viewer for authors (preview) and employees: PDF, video, image, Markdown, or a Word download. */
export function AssetViewer({ asset }: { asset: ViewableAsset }) {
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
        <PdfViewer assetId={asset.id} name={asset.name} />
      </Suspense>
    );
  }
  if (asset.kind === 'MARKDOWN') {
    if (text.isPending) return loading(asset.name);
    if (text.isError) return failed;
    return (
      <Suspense fallback={loading(asset.name)}>
        <MarkdownView text={text.data} />
      </Suspense>
    );
  }
  if (cookie.isPending) return loading(asset.name);
  if (cookie.isError) return failed;

  const src = assetFileUrl(asset.id);
  switch (asset.kind) {
    case 'MP4':
      return (
        <video controls preload="metadata" className="w-full rounded-md bg-black" aria-label={asset.name}>
          <source src={src} type="video/mp4" />
        </video>
      );
    case 'PNG':
    case 'JPEG':
    case 'WEBP':
      return <img src={src} alt={asset.name} className="max-h-[70vh] w-full rounded-md object-contain" />;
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
              className="inline-flex h-9 items-center gap-2 rounded-md border border-border-strong bg-surface px-4 text-base font-medium text-fg hover:bg-surface-hover"
            >
              <Download size={16} aria-hidden="true" /> Download {asset.name}
            </a>
          }
        />
      );
  }
}
