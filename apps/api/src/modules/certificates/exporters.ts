import type { CertificatePayload } from '@skillforge/shared';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { PDF_OPTIONS } from '../../common/pdf/pdf-fonts';
import { PdfText } from '../../common/pdf/pdf-text';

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

const longDate = (timeZone = 'UTC') => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone });

/** A4 landscape PDF with the name, course, date, issuer, certificate number and a QR code to the verification page. */
export class InternalPdfExporter implements CertificateExporter {
  readonly format = 'INTERNAL_PDF' as const;

  async generate(c: CertificateEntity): Promise<ExportedCertificate> {
    const qr = await QRCode.toBuffer(c.verificationUrl, { type: 'png', margin: 1, width: 240, errorCorrectionLevel: 'M' });
    const doc = new PDFDocument({
      ...PDF_OPTIONS,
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

    const pdf = new PdfText(doc);
    const width = w - 120;
    const centred = (value: string, y: number, size: number, bold: boolean, color: string, maxLines = 1) =>
      pdf.draw(value, 60, y, { size, bold, color, width, align: 'center', maxLines });
    // Long names and titles get smaller letters, then a second line, so they never run into the next line.
    const fitted = (value: string, y: number, max: number, min: number, height: number, color: string) => {
      const size = pdf.fitSize(value, width, max, min, true);
      const lines = pdf.countLines(value, { size, bold: true, width, maxLines: 2 });
      centred(value, y + Math.max(0, height - PdfText.height(size, lines)) / 2, size, true, color, 2);
    };

    centred(c.payload.issuer.name.toUpperCase(), 68, 12, true, muted);
    centred('Certificate of Completion', 92, 34, true, ink);
    centred('This certifies that', 168, 14, false, muted);
    fitted(c.payload.recipient.full_name, 192, 30, 14, 44, brand);
    centred('has passed the course', 246, 14, false, muted);
    fitted(c.payload.achievement.course_title, 270, 22, 11, 34, ink);
    centred(`Version ${c.payload.achievement.course_version}`, 308, 11, false, muted);

    const dates = longDate(c.timeZone);
    const details = [`Issued on ${dates.format(c.issuedAt)}`, c.expiresAt ? `Valid until ${dates.format(c.expiresAt)}` : 'Does not expire'];
    centred(details.join('   ·   '), 348, 12, false, ink);

    const qrSize = 110;
    const qrX = w - 60 - qrSize;
    const qrY = h - 60 - qrSize - 14;
    doc.image(qr, qrX, qrY, { width: qrSize, height: qrSize });
    pdf.draw('Scan to verify', qrX, qrY + qrSize + 2, { size: 8, color: muted, width: qrSize, align: 'center' });

    const left = { width: qrX - 90 };
    pdf.draw('Certificate number', 70, h - 138, { ...left, size: 9, bold: true, color: ink });
    // Hexadecimal digits only, so the reader's own fixed-width font will do.
    doc.font('Courier').fontSize(10).fillColor(ink).text(c.credentialUuid, 70, h - 122);
    pdf.draw('Check this certificate at', 70, h - 102, { ...left, size: 9, bold: true, color: ink });
    pdf.draw(c.verificationUrl, 70, h - 88, { ...left, size: 9, color: brand, maxLines: 2, link: c.verificationUrl });
    pdf.draw(`Issued by ${c.payload.issuer.name}`, 70, h - 63, { ...left, size: 8, color: muted, maxLines: 1 });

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
