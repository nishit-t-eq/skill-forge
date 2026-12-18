import busboy from 'busboy';
import type { Request } from 'express';
import { AppError } from '../../common/errors';

export interface SmallUpload {
  fileName: string;
  text: string;
  fields: Record<string, string>;
}

/**
 * Reads a small text file and its form fields from a multipart request into memory, refusing
 * anything over `maxBytes`. The file must be UTF-8 (a byte order mark is allowed).
 */
export function readSmallTextUpload(req: Request, maxBytes: number, tooLargeMessage: string): Promise<SmallUpload> {
  const type = req.get('content-type') ?? '';
  if (!type.toLowerCase().startsWith('multipart/form-data')) {
    return Promise.reject(AppError.badRequest('NOT_MULTIPART', 'Send the file as multipart/form-data in a field named "file".'));
  }
  return new Promise((resolve, reject) => {
    let parser: busboy.Busboy;
    try {
      parser = busboy({ headers: req.headers, limits: { files: 1, fields: 10, fieldSize: 4096, fileSize: maxBytes } });
    } catch {
      reject(AppError.badRequest('NOT_MULTIPART', 'The upload could not be read.'));
      return;
    }
    const fields: Record<string, string> = {};
    const chunks: Buffer[] = [];
    let fileName: string | null = null;
    let tooLarge = false;
    let settled = false;
    const fail = (err: AppError) => {
      if (settled) return;
      settled = true;
      req.unpipe(parser);
      req.resume();
      reject(err);
    };

    parser.on('field', (name, value) => {
      fields[name] = value;
    });
    parser.on('file', (field, stream, info) => {
      if (field !== 'file' || fileName !== null) {
        stream.resume();
        return;
      }
      fileName = (info.filename ?? 'people.csv').split(/[\\/]/).pop()!.slice(0, 200) || 'people.csv';
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('limit', () => {
        tooLarge = true;
      });
    });
    parser.on('error', () => fail(AppError.badRequest('UPLOAD_FAILED', 'The upload was interrupted. Please try again.')));
    parser.on('close', () => {
      if (settled) return;
      if (fileName === null) return fail(AppError.badRequest('NO_FILE', 'Choose a file to upload.'));
      if (tooLarge) return fail(AppError.unprocessable('FILE_TOO_LARGE', tooLargeMessage));
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      } catch {
        return fail(AppError.unprocessable('NOT_UTF8', 'The file is not saved as UTF-8 text. In Excel, use "Save as" and choose "CSV UTF-8".'));
      }
      settled = true;
      resolve({ fileName, text, fields });
    });
    req.pipe(parser);
  });
}
