import { scormRuntime, type ScormBoot } from '@skillforge/shared';

/** Content types by file extension. Anything else is served as a download type the browser will not run. */
const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  xhtml: 'application/xhtml+xml; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  xsd: 'application/xml; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  vtt: 'text/vtt; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  pdf: 'application/pdf',
  wasm: 'application/wasm',
};

export function mimeFor(path: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? '';
  return MIME[ext] ?? 'application/octet-stream';
}

export const isHtml = (path: string) => /\.(html?|xhtml)$/i.test(path);

/** Largest page the server reads into memory to add the API object; larger pages are sent as they are. */
export const MAX_INJECT_BYTES = 5 * 1024 * 1024;

/** JSON that is safe inside a <script> element. */
const scriptJson = (v: unknown) =>
  JSON.stringify(v)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

/** The script that defines the SCORM API object in the page, before any of the package's own scripts run. */
export function runtimeScript(boot: ScormBoot): string {
  return `<script>(${scormRuntime.toString()})(window, ${scriptJson(boot)});</script>`;
}

/** Adds the runtime script right after <head> (or <html>, or at the very start), so it runs first. */
export function injectRuntime(html: string, boot: ScormBoot): string {
  const script = runtimeScript(boot);
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + script + html.slice(head.index + head[0].length);
  const root = /<html(\s[^>]*)?>/i.exec(html);
  if (root) return html.slice(0, root.index + root[0].length) + script + html.slice(root.index + root[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return doctype[0] + script + html.slice(doctype[0].length);
  return script + html;
}

/**
 * Headers of every package file (ADR-026). The CSP sandbox gives the page an opaque origin: it cannot
 * read the app's cookies or storage, call the API with the learner's session, or reach the parent page
 * except by postMessage. Scripts, inline scripts and forms work, as authoring tools need them. No
 * allow-same-origin, no allow-popups, no top navigation.
 */
export function packageHeaders(origin: string): Record<string, string> {
  return {
    'Content-Security-Policy': [
      'sandbox allow-scripts allow-forms',
      `default-src 'self' ${origin} 'unsafe-inline' 'unsafe-eval' data: blob:`,
      "object-src 'none'",
      `form-action 'self' ${origin}`,
      `frame-ancestors 'self' ${origin}`,
      `base-uri 'self' ${origin}`,
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    // Loads from the opaque-origin page count as cross-origin; the link token is what protects the files.
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Frame-Options': 'SAMEORIGIN',
  };
}
