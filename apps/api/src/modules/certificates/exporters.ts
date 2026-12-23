import type { CertificatePayload } from '@skillforge/shared';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

/** A certificate as the exporters see it (master spec 12.2). */
export interface CertificateEntity {
  id: string;
  credentialUuid: string;
  payload: CertificatePayload;
  issuedAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  /** Full address of the public verification page, on the current server name. */
  verificationUrl: string;
  /** Company time zone for the dates printed on the PDF (ADR-030); UTC when not given. */
  timeZone?: string;
}

export interface ExportedCertificate {
  buffer: Buffer;
  mimeType: string;
  extension: string;
}

/** Pluggable certificate formats (master spec 12.2). New formats need no change to the stored record. */
export interface CertificateExporter {
  format: 'INTERNAL_PDF' | 'OPEN_BADGE_V2' | 'OPEN_BADGE_V3';
  generate(certificate: CertificateEntity): Promise<ExportedCertificate>;
}

/**
 * Fonts for every PDF the app draws (certificates, report files): the standard PDF fonts, built into
 * every PDF reader, so nothing is embedded. They cover Western European text (Windows-1252).
 */
export const PDF_FONTS = { regular: 'Helvetica', bold: 'Helvetica-Bold', mono: 'Courier' } as const;

const longDate = (timeZone = 'UTC') => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone });

/** A4 landscape PDF with the name, course, date, issuer, certificate number and a QR code to the verification page. */
export class InternalPdfExporter implements CertificateExporter {
  readonly format = 'INTERNAL_PDF' as const;

  async generate(c: CertificateEntity): Promise<ExportedCertificate> {
    const qr = await QRCode.toBuffer(c.verificationUrl, { type: 'png', margin: 1, width: 240, errorCorrectionLevel: 'M' });
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: 0,
      info: {
        Title: `Certificate: ${c.payload.achievement.course_title}`,
        Author: c.payload.issuer.name,
        Subject: `Certificate ${c.credentialUuid}`,
        // A fixed date keeps the file the same each time it is downloaded.
        CreationDate: c.issuedAt,
      },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    const done = new Promise<Buffer>((resolve, reject) => {
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    const w = doc.page.width;
    const h = doc.page.height;
    const brand = '#2563eb';
    const ink = '#0f172a';
    const muted = '#475569';
    doc.rect(24, 24, w - 48, h - 48).lineWidth(3).strokeColor(brand).stroke();
    doc.rect(32, 32, w - 64, h - 64).lineWidth(0.75).strokeColor('#94a3b8').stroke();

    const text = (value: string, y: number, size: number, font: string, color: string) =>
      doc.font(font).fontSize(size).fillColor(color).text(value, 60, y, { width: w - 120, align: 'center' });

    text(c.payload.issuer.name.toUpperCase(), 70, 12, PDF_FONTS.bold, muted);
    text('Certificate of Completion', 100, 36, PDF_FONTS.bold, ink);
    text('This certifies that', 170, 14, PDF_FONTS.regular, muted);
    text(c.payload.recipient.full_name, 196, 30, PDF_FONTS.bold, brand);
    text('has passed the course', 250, 14, PDF_FONTS.regular, muted);
    text(c.payload.achievement.course_title, 276, 22, PDF_FONTS.bold, ink);
    text(`Version ${c.payload.achievement.course_version}`, 308, 11, PDF_FONTS.regular, muted);

    const dates = longDate(c.timeZone);
    const details = [`Issued on ${dates.format(c.issuedAt)}`, c.expiresAt ? `Valid until ${dates.format(c.expiresAt)}` : 'Does not expire'];
    text(details.join('   ·   '), 350, 12, PDF_FONTS.regular, ink);

    const qrSize = 110;
    const qrX = w - 60 - qrSize;
    const qrY = h - 60 - qrSize - 14;
    doc.image(qr, qrX, qrY, { width: qrSize, height: qrSize });
    doc.font(PDF_FONTS.regular).fontSize(8).fillColor(muted).text('Scan to verify', qrX, qrY + qrSize + 4, { width: qrSize, align: 'center' });

    doc.font(PDF_FONTS.bold).fontSize(9).fillColor(ink).text('Certificate number', 70, h - 136);
    doc.font(PDF_FONTS.mono).fontSize(10).fillColor(ink).text(c.credentialUuid, 70, h - 122);
    doc.font(PDF_FONTS.bold).fontSize(9).fillColor(ink).text('Check this certificate at', 70, h - 100);
    doc.font(PDF_FONTS.regular).fontSize(9).fillColor(brand).text(c.verificationUrl, 70, h - 86, { width: qrX - 90, link: c.verificationUrl, underline: false });
    doc.font(PDF_FONTS.regular).fontSize(8).fillColor(muted).text(`Issued by ${c.payload.issuer.name}`, 70, h - 66);

    doc.end();
    return { buffer: await done, mimeType: 'application/pdf', extension: 'pdf' };
  }
}

/**
 * Open Badges 3.0 credential (W3C Verifiable Credentials data model), unsigned (master spec 12.2, test 15).
 * Not offered in the app yet: a real badge needs an issuer key pair and a signed proof.
 */
export class OpenBadgeV3Exporter implements CertificateExporter {
  readonly format = 'OPEN_BADGE_V3' as const;

  async generate(c: CertificateEntity): Promise<ExportedCertificate> {
    const json = JSON.stringify(this.credential(c), null, 2);
    return { buffer: Buffer.from(json, 'utf8'), mimeType: 'application/ld+json', extension: 'json' };
  }

  credential(c: CertificateEntity): Record<string, unknown> {
    const p = c.payload;
    const base = p.issuer.verification_base_url.replace(/\/verify$/, '');
    const passMark = p.achievement.passing_score == null ? '' : ` with at least ${p.achievement.passing_score}%`;
    return {
      '@context': ['https://www.w3.org/ns/credentials/v2', 'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json'],
      id: `urn:uuid:${c.credentialUuid}`,
      type: ['VerifiableCredential', 'OpenBadgeCredential'],
      name: p.achievement.course_title,
      issuer: { id: base, type: ['Profile'], name: p.issuer.name },
      validFrom: c.issuedAt.toISOString(),
      ...(c.expiresAt ? { validUntil: c.expiresAt.toISOString() } : {}),
      credentialSubject: {
        type: ['AchievementSubject'],
        // Identified by name only: the email address and employee code stay inside the company.
        identifier: [{ type: 'IdentityObject', identityType: 'name', identityHash: p.recipient.full_name, hashed: false }],
        achievement: {
          id: `${base}/courses/${p.achievement.course_id}/versions/${p.achievement.course_version}`,
          type: ['Achievement'],
          name: p.achievement.course_title,
          description: `Version ${p.achievement.course_version} of ${p.achievement.course_title}.`,
          criteria: { narrative: `Pass the course${passMark}.` },
        },
      },
      evidence: [{ id: c.verificationUrl, type: ['Evidence'], name: 'Verification page' }],
    };
  }
}
