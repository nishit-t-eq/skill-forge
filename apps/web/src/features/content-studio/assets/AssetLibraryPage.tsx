import {
  ASSET_KIND_LABELS,
  ASSET_KINDS,
  MAX_UPLOAD_BYTES,
  storageUsageLabel,
  type AssetItem,
  type AssetKind,
  type AssetStorageUsage,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Eye, FolderOpen, Search, Trash2, TriangleAlert, Upload, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type DragEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Drawer } from '@/components/ui/Drawer';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { api, ApiError } from '@/lib/apiClient';
import { formatBytes, formatDuration } from '@/lib/formatters';
import { uploadAsset, type UploadHandle } from '@/lib/upload';
import { AssetViewer } from '../viewer/AssetViewer';

export const assetKeys = {
  list: (q: string, kind: string) => ['assets', q, kind] as const,
  storage: ['assets', 'storage'] as const,
};

/**
 * Choices of the Type filter: one per label, so PNG, JPEG and WebP show once as "Image". A choice with one
 * kind is filtered by the server; one with several (images) lists all files and keeps those kinds.
 */
export const KIND_FILTERS: { value: string; label: string; kinds: AssetKind[] }[] = (() => {
  const byLabel = new Map<string, AssetKind[]>();
  for (const k of ASSET_KINDS) byLabel.set(ASSET_KIND_LABELS[k], [...(byLabel.get(ASSET_KIND_LABELS[k]) ?? []), k]);
  return [...byLabel].map(([label, kinds]) => ({ value: kinds.length === 1 ? kinds[0]! : label.toUpperCase(), label, kinds }));
})();

/** Uploads sent at once; the rest wait their turn. The server allows 3 per person by default. */
export const PARALLEL_UPLOADS = 3;

const ACCEPT = '.pdf,.docx,.mp4,.png,.jpg,.jpeg,.webp,.md,application/pdf,video/mp4,image/png,image/jpeg,image/webp,text/markdown';
const inputClass = 'h-9 rounded-md border border-border-strong bg-surface px-3 text-base text-fg';
const dateFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

interface UploadRow {
  key: string;
  name: string;
  progress: number;
  error?: string;
  /** Set while the file waits for its turn. */
  file?: File;
  handle?: UploadHandle;
}

/** 90% of the quota or more. */
function nearlyFull(u: AssetStorageUsage): boolean {
  return !!u.quotaBytes && u.usedBytes >= 0.9 * u.quotaBytes;
}

function detail(a: AssetItem): string {
  if (a.pageCount != null) return `${a.pageCount} page${a.pageCount === 1 ? '' : 's'}`;
  if (a.durationSeconds != null) return formatDuration(a.durationSeconds);
  return '—';
}

/** Asset library (spec 4.4): every file authors can put into courses. */
export function AssetLibraryPage() {
  const queryClient = useQueryClient();
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const filter = KIND_FILTERS.find((f) => f.value === kind);
  const serverKind = filter?.kinds.length === 1 ? filter.kinds[0] : undefined;
  const [uploads, setUploads] = useState<UploadRow[]>([]);
  const [dragging, setDragging] = useState(false);
  const [preview, setPreview] = useState<AssetItem | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<AssetItem | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const ids = { search: useId(), kind: useId() };

  const list = useQuery({
    queryKey: assetKeys.list(q, kind),
    queryFn: ({ signal }) => api.get<AssetItem[]>('/assets', { q: q.trim() || undefined, kind: serverKind }, signal),
    select: (items) => (filter && !serverKind ? items.filter((a) => filter.kinds.includes(a.kind)) : items),
  });

  const storage = useQuery({
    queryKey: assetKeys.storage,
    queryFn: ({ signal }) => api.get<AssetStorageUsage>('/assets/storage', undefined, signal),
  });

  const patch = (key: string, change: Partial<UploadRow>) =>
    setUploads((rows) => rows.map((r) => (r.key === key ? { ...r, ...change } : r)));

  const start = (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      const key = `${file.name}-${file.size}-${Math.random().toString(36).slice(2)}`;
      if (file.size > MAX_UPLOAD_BYTES) {
        setUploads((rows) => [...rows, { key, name: file.name, progress: 0, error: 'Files can be up to 250 MB.' }]);
        continue;
      }
      setUploads((rows) => [...rows, { key, name: file.name, progress: 0, file }]);
    }
  };

  const send = (key: string, file: File) => {
    const handle = uploadAsset(file, (p) => patch(key, { progress: p }));
    patch(key, { handle, file: undefined });
    handle.promise.then(
      (res) => {
        setUploads((rows) => rows.filter((r) => r.key !== key));
        void queryClient.invalidateQueries({ queryKey: ['assets'] });
        toast.success(
          res.duplicateOf
            ? `Uploaded ${res.asset.name}. It is the same file as “${res.duplicateOf.name}”, which is already in the library.`
            : `Uploaded ${res.asset.name}.`,
        );
      },
      (err: unknown) => {
        if (err instanceof ApiError && err.code === 'CANCELLED') setUploads((rows) => rows.filter((r) => r.key !== key));
        else patch(key, { error: err instanceof ApiError ? err.message : 'The upload failed. Please try again.' });
      },
    );
  };

  // Sends waiting files, a few at a time, in the order they were chosen.
  const sent = useRef(new Set<string>());
  useEffect(() => {
    let active = uploads.filter((u) => !u.file && !u.error).length;
    for (const u of uploads) {
      if (active >= PARALLEL_UPLOADS) break;
      if (!u.file || sent.current.has(u.key)) continue;
      sent.current.add(u.key);
      active++;
      send(u.key, u.file);
    }
  });

  const remove = useMutation({
    mutationFn: (a: AssetItem) => api.delete(`/assets/${a.id}`),
    onSuccess: async (_r, a) => {
      setConfirmDelete(null);
      await queryClient.invalidateQueries({ queryKey: ['assets'] });
      toast.success(`Deleted ${a.name}.`);
    },
    onError: (err) => {
      setConfirmDelete(null);
      toast.error(err instanceof ApiError ? err.message : 'Could not delete the file. Please try again.');
    },
  });

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) start(e.dataTransfer.files);
  };

  return (
    <div className="space-y-4">
      <Card>
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={`m-4 flex flex-col items-center gap-2 rounded-md border-2 border-dashed px-6 py-8 text-center ${
            dragging ? 'border-brand bg-brand-soft' : 'border-border-strong'
          }`}
        >
          <Upload size={22} aria-hidden="true" className="text-brand" />
          <p className="text-base font-medium text-fg">Drop files here, or</p>
          <Button variant="primary" onClick={() => fileInput.current?.click()}>
            Choose files
          </Button>
          <p className="text-sm text-fg-secondary">PDF, Word (.docx), MP4 video, PNG, JPEG, WebP or Markdown. Up to 250 MB each.</p>
          {storage.data && (
            <p
              className={`text-sm ${nearlyFull(storage.data) ? 'font-medium text-pill-review-fg' : 'text-fg-secondary'}`}
              title="Space your company's files take on the server. Deleted files still count until they are removed from the server."
            >
              {storageUsageLabel(storage.data)}
            </p>
          )}
          <input
            ref={fileInput}
            type="file"
            multiple
            accept={ACCEPT}
            className="sr-only"
            aria-label="Choose files to upload"
            onChange={(e) => {
              if (e.target.files) start(e.target.files);
              e.target.value = '';
            }}
          />
        </div>
        {uploads.length > 0 && (
          <ul className="space-y-2 px-4 pb-4" aria-label="Uploads">
            {uploads.map((u) => (
              <li key={u.key} className="flex items-center gap-3">
                <span className="w-48 truncate text-sm text-fg">{u.name}</span>
                {u.error ? (
                  <span role="alert" className="flex-1 text-sm text-pill-review-fg">
                    {u.error}
                  </span>
                ) : u.file ? (
                  <span className="flex-1 text-sm text-fg-secondary">Waiting for the other uploads to finish</span>
                ) : (
                  <progress className="h-2 flex-1" max={1} value={u.progress} aria-label={`Uploading ${u.name}`} />
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={u.error ? `Dismiss ${u.name}` : `Cancel upload of ${u.name}`}
                  onClick={() =>
                    u.error || u.file ? setUploads((rows) => rows.filter((r) => r.key !== u.key)) : u.handle?.cancel()
                  }
                >
                  <X size={16} aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <header className="flex flex-wrap items-end gap-3 border-b border-border-subtle px-4 py-3">
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.search} className="text-sm font-medium text-fg-secondary">
              Search by name
            </label>
            <div className="relative">
              <Search size={16} aria-hidden="true" className="absolute left-2.5 top-2.5 text-fg-secondary" />
              <input id={ids.search} className={`${inputClass} pl-8`} value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.kind} className="text-sm font-medium text-fg-secondary">
              Type
            </label>
            <select id={ids.kind} className={inputClass} value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">All types</option>
              {KIND_FILTERS.map((f) => (
                <option key={f.value} value={f.value}>
                  {f.label}
                </option>
              ))}
            </select>
          </div>
        </header>
        {list.isPending ? (
          <div role="status" aria-label="Loading files" className="space-y-2 p-4">
            <div className="skeleton h-10" />
            <div className="skeleton h-10" />
          </div>
        ) : list.isError ? (
          <StateMessage role="alert" icon={TriangleAlert} title="Could not load the library" body="Please try again in a moment." />
        ) : list.data.length === 0 ? (
          <StateMessage
            icon={FolderOpen}
            title={q || kind ? 'No files match' : 'No files yet'}
            body={q || kind ? 'Try another name or type.' : 'Upload PDFs, videos and documents to use them in courses.'}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-fg-secondary">
                <tr>
                  <th className="px-4 py-2 font-medium">Name</th>
                  <th className="px-4 py-2 font-medium">Type</th>
                  <th className="px-4 py-2 font-medium">Size</th>
                  <th className="px-4 py-2 font-medium">Pages or length</th>
                  <th className="px-4 py-2 font-medium">Uploaded by</th>
                  <th className="px-4 py-2 font-medium">Date</th>
                  <th className="px-4 py-2 font-medium">Used in</th>
                  <th className="px-4 py-2">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {list.data.map((a) => (
                  <tr key={a.id}>
                    <td className="max-w-xs truncate px-4 py-2 font-medium text-fg">{a.name}</td>
                    <td className="px-4 py-2">
                      <Pill>{ASSET_KIND_LABELS[a.kind]}</Pill>
                    </td>
                    <td className="px-4 py-2 text-fg-secondary">{formatBytes(a.sizeBytes)}</td>
                    <td className="px-4 py-2 text-fg-secondary">{detail(a)}</td>
                    <td className="px-4 py-2 text-fg-secondary">{a.uploadedBy.fullName}</td>
                    <td className="px-4 py-2 text-fg-secondary">{dateFmt.format(new Date(a.createdAt))}</td>
                    <td className="px-4 py-2">
                      {a.usedIn.length === 0 ? (
                        <span className="text-fg-secondary">Not used</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {a.usedIn.map((u) => (
                            <Pill key={u.courseId} tone={u.published ? 'brand' : 'neutral'}>
                              {u.title}
                              {u.published ? '' : ' (draft)'}
                            </Pill>
                          ))}
                        </div>
                      )}
                      {a.kind === 'DOCX' && (
                        <p className="mt-1 text-xs text-fg-secondary">Upload a PDF version for tracked reading.</p>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2 text-right">
                      <Button size="sm" variant="ghost" aria-label={`Preview ${a.name}`} onClick={() => setPreview(a)}>
                        <Eye size={16} aria-hidden="true" />
                      </Button>
                      <Button size="sm" variant="ghost" aria-label={`Delete ${a.name}`} onClick={() => setConfirmDelete(a)}>
                        <Trash2 size={16} aria-hidden="true" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Drawer open={!!preview} onClose={() => setPreview(null)} title={preview?.name ?? ''} description="Preview, as employees see it">
        {preview && <AssetViewer asset={preview} />}
      </Drawer>

      <Drawer
        open={!!confirmDelete}
        onClose={() => setConfirmDelete(null)}
        title={`Delete ${confirmDelete?.name ?? ''}?`}
        description="The file disappears from the library. Courses already published keep working."
        footer={
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirmDelete(null)}>Keep it</Button>
            <Button variant="primary" disabled={remove.isPending} onClick={() => confirmDelete && remove.mutate(confirmDelete)}>
              Delete
            </Button>
          </div>
        }
      >
        {confirmDelete && confirmDelete.usedIn.length > 0 ? (
          <p className="text-base text-fg">
            Draft courses that use it: {confirmDelete.usedIn.map((u) => u.title).join(', ')}. They will need another file before
            they can be published.
          </p>
        ) : (
          <p className="text-base text-fg">No course uses this file.</p>
        )}
      </Drawer>
    </div>
  );
}
