import {
  SCORM_VERSION_LABELS,
  scaledToPercent,
  scormOutcome,
  type CourseDetail,
  type ScormFrameMessage,
  type ScormLaunch,
  type ScormOutcome,
} from '@skillforge/shared';
import { useMutation } from '@tanstack/react-query';
import { Eye, FileArchive, TriangleAlert, Upload, X } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { ScormFrame } from '@/features/my-learning/ScormPlayer';
import { ApiError } from '@/lib/apiClient';
import { formatBytes } from '@/lib/formatters';
import type { UploadHandle } from '@/lib/upload';
import { courseApi } from './courseApi';

const MAX_BYTES = 250 * 1024 * 1024;

const outcomeText = (o: ScormOutcome) => {
  const pct = scaledToPercent(o.scaled);
  const parts = [
    o.completion === 'completed' ? 'Completed' : o.completion === 'incomplete' ? 'Not finished' : 'Not started',
    o.success === 'passed' ? 'passed' : o.success === 'failed' ? 'not passed' : null,
    pct != null ? `score ${pct}%` : null,
  ];
  return parts.filter(Boolean).join(', ');
};

/**
 * Package tab of a SCORM course (ADR-026): upload a .zip exported from an authoring tool, see why a
 * package cannot be used, and try the draft package in preview mode (nothing is saved).
 */
export function ScormPackageTab({
  course,
  dirty,
  onUploaded,
}: {
  course: CourseDetail;
  dirty: boolean;
  onUploaded: (detail: CourseDetail) => void;
}) {
  const pkg = course.draft.config.scorm ?? null;
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const handle = useRef<UploadHandle<CourseDetail> | null>(null);
  const [progress, setProgress] = useState<{ name: string; fraction: number } | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [preview, setPreview] = useState<ScormLaunch | null>(null);
  const [live, setLive] = useState<ScormOutcome | null>(null);

  const upload = (file: File) => {
    setProblems([]);
    if (!/\.zip$/i.test(file.name)) {
      setProblems(['Choose a .zip file. Export the course from your authoring tool as SCORM 2004 or SCORM 1.2.']);
      return;
    }
    if (file.size > MAX_BYTES) {
      setProblems(['SCORM packages can be up to 250 MB.']);
      return;
    }
    setPreview(null);
    setProgress({ name: file.name, fraction: 0 });
    const h = courseApi.uploadScorm(course.id, file, (fraction) => setProgress({ name: file.name, fraction }));
    handle.current = h;
    h.promise
      .then((detail) => {
        onUploaded(detail);
        toast.success('Package uploaded to the draft. Publish to give it to learners.');
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.code === 'CANCELLED') return;
        const list = err instanceof ApiError ? (err.details?.problems as string[] | undefined) : undefined;
        setProblems(list?.length ? list : [err instanceof ApiError ? err.message : 'The upload failed. Please try again.']);
      })
      .finally(() => {
        handle.current = null;
        setProgress(null);
        if (input.current) input.current.value = '';
      });
  };

  const open = useMutation({
    mutationFn: () => courseApi.scormPreview(course.id),
    onSuccess: (l) => {
      setLive(null);
      setPreview(l);
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : 'Could not open the preview.'),
  });
  const onMessage = (m: ScormFrameMessage) => {
    if (pkg) setLive(scormOutcome(pkg.version, m.values, course.draft.passingScore));
  };

  return (
    <div className="space-y-4">
      {pkg ? (
        <div className="max-w-3xl rounded-md border border-border-subtle p-4">
          <div className="flex items-center gap-2">
            <FileArchive size={18} className="text-brand" aria-hidden="true" />
            <h3 className="text-base font-semibold text-fg">{pkg.title}</h3>
          </div>
          <dl className="mt-3 grid grid-cols-[10rem_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-fg-secondary">File</dt>
            <dd className="text-fg">{pkg.fileName}</dd>
            <dt className="text-fg-secondary">Format</dt>
            <dd className="text-fg">
              {SCORM_VERSION_LABELS[pkg.version]}
              {pkg.schemaVersion ? ` (${pkg.schemaVersion})` : ''}
            </dd>
            <dt className="text-fg-secondary">Start page</dt>
            <dd className="break-all text-fg">{pkg.launchHref}</dd>
            <dt className="text-fg-secondary">Contents</dt>
            <dd className="text-fg">
              {pkg.fileCount} files, {formatBytes(pkg.unpackedBytes)}
            </dd>
            <dt className="text-fg-secondary">Fingerprint</dt>
            <dd className="font-mono text-xs text-fg">{pkg.sha256.slice(0, 16)}</dd>
          </dl>
        </div>
      ) : (
        <StateMessage
          icon={FileArchive}
          title="No package yet"
          body="Upload the .zip file your authoring tool exports as SCORM 2004 or SCORM 1.2. The file imsmanifest.xml must be at the top level of the ZIP."
        />
      )}

      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={input}
          id={inputId}
          type="file"
          accept=".zip,application/zip"
          className="sr-only"
          disabled={!!progress || dirty}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) upload(f);
          }}
        />
        <Button variant="primary" disabled={!!progress || dirty} onClick={() => input.current?.click()}>
          <Upload size={14} aria-hidden="true" /> {pkg ? 'Replace package' : 'Upload package'}
        </Button>
        <label htmlFor={inputId} className="sr-only">
          SCORM package (.zip)
        </label>
        {pkg && (
          <Button disabled={open.isPending || !!progress} onClick={() => open.mutate()}>
            <Eye size={14} aria-hidden="true" /> Preview
          </Button>
        )}
        {dirty && (
          <span className="text-sm text-fg-secondary">Save or discard your changes before uploading.</span>
        )}
      </div>

      {progress && (
        <div className="flex max-w-xl items-center gap-3 text-sm">
          <span className="truncate text-fg">{progress.name}</span>
          <progress className="h-2 flex-1" max={1} value={progress.fraction} aria-label={`Uploading ${progress.name}`} />
          <Button size="sm" onClick={() => handle.current?.cancel()}>
            Cancel
          </Button>
        </div>
      )}

      {problems.length > 0 && (
        <div role="alert" className="max-w-3xl rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
          <p className="flex items-center gap-2 font-semibold">
            <TriangleAlert size={16} aria-hidden="true" /> This package cannot be used
          </p>
          <ul className="mt-1 list-disc space-y-1 pl-6">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}

      {preview && pkg && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="flex-1 text-base font-semibold text-fg">Preview (nothing is saved)</h3>
            <span role="status" className="text-sm text-fg-secondary">
              {live ? `The package reports: ${outcomeText(live)}` : 'Waiting for the package to start…'}
            </span>
            <Button size="sm" onClick={() => setPreview(null)}>
              <X size={14} aria-hidden="true" /> Close preview
            </Button>
          </div>
          <ScormFrame launch={preview} title={`Preview of ${pkg.title}`} onMessage={onMessage} />
        </div>
      )}
    </div>
  );
}
