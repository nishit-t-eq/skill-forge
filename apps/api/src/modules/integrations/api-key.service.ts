import { Inject, Injectable } from '@nestjs/common';
import { apiKeyStatus, type ApiKeyItem, type ApiKeyListResponse, type ApiKeyScope, type CreateApiKeyInput, type CreatedApiKey } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import { displayPrefix, generateApiKey, hashApiKey } from '../iam/api-key-auth';
import { clock } from '../../common/clock';

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

interface KeyRow {
  id: string;
  name: string;
  public_id: string;
  scopes: string[];
  created_at: Date;
  expires_at: Date | null;
  last_used_at: Date | null;
  revoked_at: Date | null;
  creator_id: string | null;
  creator_name: string | null;
}

function toItem(r: KeyRow, now = clock.now()): ApiKeyItem {
  return {
    id: r.id,
    name: r.name,
    displayPrefix: displayPrefix(r.public_id),
    scopes: (Array.isArray(r.scopes) ? r.scopes : []) as ApiKeyScope[],
    status: apiKeyStatus(r.revoked_at, r.expires_at, now),
    createdAt: iso(r.created_at)!,
    createdBy: r.creator_id && r.creator_name ? { id: r.creator_id, fullName: r.creator_name } : null,
    expiresAt: iso(r.expires_at),
    lastUsedAt: iso(r.last_used_at),
    revokedAt: iso(r.revoked_at),
  };
}

/** Super Admin management of API keys (ADR-023). Keys are checked by ApiKeyAuthenticator. */
@Injectable()
export class ApiKeyService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
  ) {}

  private query() {
    return this.db
      .selectFrom('api_keys as k')
      .leftJoin('users as u', 'u.id', 'k.created_by')
      .select(['k.id', 'k.name', 'k.public_id', 'k.scopes', 'k.created_at', 'k.expires_at', 'k.last_used_at', 'k.revoked_at', 'u.id as creator_id', 'u.full_name as creator_name']);
  }

  async list(actor: Actor): Promise<ApiKeyListResponse> {
    const rows = await this.query().where('k.tenant_id', '=', actor.tenantId).orderBy('k.revoked_at').orderBy('k.created_at', 'desc').execute();
    return { keys: rows.map((r) => toItem(r)) };
  }

  /** Creates a key. The full key is in the answer once and is never stored. Audited as api_key.create. */
  async create(actor: Actor, input: CreateApiKeyInput, meta: RequestMeta): Promise<CreatedApiKey> {
    // The key works until the end of the chosen day (UTC).
    const expiresAt = input.expiresOn ? new Date(`${input.expiresOn}T23:59:59.999Z`) : null;
    if (expiresAt && expiresAt.getTime() <= clock.ms()) throw AppError.unprocessable('EXPIRY_IN_PAST', 'The expiry date must be today or later.');
    const { publicId, token } = generateApiKey();
    const id = newId();
    const scopes = [...new Set(input.scopes)].sort();
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx
        .insertInto('api_keys')
        .values({ id, tenant_id: actor.tenantId, public_id: publicId, name: input.name, scopes: JSON.stringify(scopes), secret_sha256: hashApiKey(token), expires_at: expiresAt, created_by: actor.userId })
        .execute();
      await ctx.audit({ action: 'api_key.create', resourceType: 'api_key', resourceId: id, details: { name: input.name, scopes, expiresAt: iso(expiresAt), prefix: displayPrefix(publicId) } });
    });
    const row = await this.query().where('k.id', '=', id).executeTakeFirstOrThrow();
    return { key: toItem(row), token };
  }

  /** Revokes a key at once. Audited as api_key.revoke. */
  async revoke(actor: Actor, id: string, meta: RequestMeta): Promise<ApiKeyItem> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const key = await ctx.tx.selectFrom('api_keys').select(['id', 'name', 'public_id', 'revoked_at']).where('id', '=', id).where('tenant_id', '=', actor.tenantId).forUpdate().executeTakeFirst();
      if (!key) throw AppError.notFound('API key');
      if (key.revoked_at) throw AppError.conflict('ALREADY_REVOKED', 'This API key was already revoked.');
      await ctx.tx.updateTable('api_keys').set({ revoked_at: clock.now(), revoked_by: actor.userId }).where('id', '=', id).execute();
      await ctx.audit({ action: 'api_key.revoke', resourceType: 'api_key', resourceId: id, details: { name: key.name, prefix: displayPrefix(key.public_id) } });
    });
    const row = await this.query().where('k.id', '=', id).executeTakeFirstOrThrow();
    return toItem(row);
  }
}
