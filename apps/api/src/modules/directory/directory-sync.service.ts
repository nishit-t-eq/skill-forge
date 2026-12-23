import { Inject, Injectable } from '@nestjs/common';
import type { DirectoryDepartment, DirectoryOrgUnitLinkInput, DirectorySyncApplyResult, DirectorySyncOverview, DirectorySyncPreview } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../../db/database';
import { RefreshStore } from '../iam/refresh-store';
import { ScopeService } from '../iam/scope.service';
import { directorySettings } from './directory-settings';
import { DirectorySync, type DirectorySourceRef } from './directory-sync';
import { GoogleDirectoryClient } from './google-directory.client';

export const DIRECTORY_SOURCE = Symbol('DIRECTORY_SOURCE');

/** Production: the Google client when the settings are complete, otherwise nothing (sync is off). */
export function directorySourceFromConfig(config: AppConfig): DirectorySourceRef {
  const s = directorySettings(config);
  return { current: s.state === 'on' ? new GoogleDirectoryClient(s.keyFile!, s.adminEmail!) : null };
}

/** Same people as the CSV import: Super Admins and L&D Admins for the whole company (ADR-020, ADR-027). */
const SYNC_ROLES = ['SUPER_ADMIN', 'LND_ADMIN'];

@Injectable()
export class DirectorySyncService {
  private readonly sync: DirectorySync;

  constructor(
    @Inject(DB) db: DB,
    uow: UnitOfWork,
    @Inject(CONFIG) config: AppConfig,
    @Inject(DIRECTORY_SOURCE) source: DirectorySourceRef,
    private readonly scope: ScopeService,
    refresh: RefreshStore,
  ) {
    this.sync = new DirectorySync(db, uow, directorySettings(config), source, (userId) => refresh.revokeAllForUser(userId));
  }

  overview(actor: Actor): Promise<DirectorySyncOverview> {
    this.assertMaySync(actor);
    return this.sync.overview(actor.tenantId);
  }

  preview(actor: Actor, meta: RequestMeta): Promise<DirectorySyncPreview> {
    this.assertMaySync(actor);
    return this.sync.startRun(toUowActor(actor), 'MANUAL', meta);
  }

  apply(actor: Actor, runId: string, token: string, meta: RequestMeta): Promise<DirectorySyncApplyResult> {
    this.assertMaySync(actor);
    return this.sync.apply(toUowActor(actor), runId, token, meta);
  }

  linkOrgUnit(actor: Actor, input: DirectoryOrgUnitLinkInput, meta: RequestMeta): Promise<DirectoryDepartment[]> {
    this.assertMaySync(actor);
    return this.sync.linkOrgUnit(toUowActor(actor), input, meta);
  }

  private assertMaySync(actor: Actor): void {
    if (!this.scope.hasTenantScope(actor, SYNC_ROLES)) {
      throw AppError.forbidden('Only a Super Admin or an L&D Admin for the whole company can use the directory sync.');
    }
  }
}
