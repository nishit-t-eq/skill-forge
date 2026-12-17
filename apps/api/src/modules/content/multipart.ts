import busboy from 'busboy';
import type { Request } from 'express';
import type { Readable } from 'node:stream';
import { AppError } from '../../common/errors';

export interface IncomingFile {
  filename: string;
  stream: Readable;
}

/**
 * Hands over the single file of a multipart upload as a stream (nothing is buffered in memory).
 * Other fields are ignored. Rejects requests that are not multipart or carry no file.
 */
export function singleFile(req: Request, handle: (file: IncomingFile) => Promise<unknown>): Promise<unknown> {
  const type = req.get('content-type') ?? '';
  if (!type.toLowerCase().startsWith('multipart/form-data')) {
    return Promise.reject(AppError.badRequest('NOT_MULTIPART', 'Send the file as multipart/form-data in a field named "file".'));
  }
  return new Promise((resolve, reject) => {
    let started = false;
    let fileStream: Readable | undefined;
    let parser: busboy.Busboy;
    const interrupted = () =>
      AppError.badRequest('UPLOAD_FAILED', 'The upload was interrupted. Please try again.');
    // A dropped connection leaves the file stream waiting for data that never comes. Fail it, so
    // the storage pipeline stops, removes its temporary file and the request settles.
    const abort = () => {
      if (!req.complete && fileStream && !fileStream.destroyed) fileStream.destroy(interrupted());
    };
    try {
      parser = busboy({ headers: req.headers, limits: { files: 1, fields: 10, fieldSize: 1024 } });
    } catch {
      reject(AppError.badRequest('NOT_MULTIPART', 'The upload could not be read.'));
      return;
    }
    parser.on('file', (_field, stream, info) => {
      if (started) {
        stream.resume();
        return;
      }
      started = true;
      fileStream = stream;
      handle({ filename: info.filename ?? 'file', stream }).then(resolve, reject);
    });
    parser.on('error', () => {
      if (fileStream && !fileStream.destroyed) fileStream.destroy(interrupted());
      reject(interrupted());
    });
    req.on('close', abort);
    parser.on('close', () => {
      if (!started) reject(AppError.badRequest('NO_FILE', 'Choose a file to upload.'));
    });
    req.pipe(parser);
  });
}
