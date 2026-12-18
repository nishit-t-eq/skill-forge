import { Module } from '@nestjs/common';
import { CONFIG, type AppConfig } from '../../config/config';
import { CertificateController } from './certificate.controller';
import { CertificateIssuer } from './certificate-issuer';
import { CertificateService } from './certificate.service';

/** Certificates: issuing on pass, the register, PDF, revoking and the public check (ADR-018). */
@Module({
  controllers: [CertificateController],
  providers: [
    { provide: CertificateIssuer, inject: [CONFIG], useFactory: (config: AppConfig) => CertificateIssuer.fromConfig(config) },
    CertificateService,
  ],
  exports: [CertificateIssuer, CertificateService],
})
export class CertificatesModule {}
