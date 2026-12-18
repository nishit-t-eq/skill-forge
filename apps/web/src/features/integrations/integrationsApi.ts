import type {
  ApiKeyItem,
  ApiKeyListResponse,
  CreateApiKeyInput,
  CreatedApiKey,
  CreateWebhookInput,
  UpdateWebhookInput,
  WebhookDeliveriesResponse,
  WebhookEndpointItem,
  WebhookListResponse,
  WebhookWithSecret,
} from '@skillforge/shared';
import { api } from '@/lib/apiClient';

export interface WebhookTestResult {
  ok: boolean;
  statusCode: number | null;
  error: string | null;
  durationMs: number;
  deliveryId: number;
}

export const integrationKeys = {
  apiKeys: ['admin', 'api-keys'] as const,
  webhooks: ['admin', 'webhooks'] as const,
  deliveries: (id: string) => ['admin', 'webhooks', id, 'deliveries'] as const,
};

/** API keys and webhooks on the Integrations page (ADR-023). */
export const integrationsApi = {
  apiKeys: (signal?: AbortSignal) => api.get<ApiKeyListResponse>('/admin/api-keys', undefined, signal),
  createApiKey: (input: CreateApiKeyInput) => api.post<CreatedApiKey>('/admin/api-keys', input),
  revokeApiKey: (id: string) => api.post<ApiKeyItem>(`/admin/api-keys/${id}/revoke`),
  webhooks: (signal?: AbortSignal) => api.get<WebhookListResponse>('/admin/webhooks', undefined, signal),
  createWebhook: (input: CreateWebhookInput) => api.post<WebhookWithSecret>('/admin/webhooks', input),
  updateWebhook: (id: string, input: UpdateWebhookInput) => api.patch<WebhookEndpointItem>(`/admin/webhooks/${id}`, input),
  rotateSecret: (id: string) => api.post<WebhookWithSecret>(`/admin/webhooks/${id}/rotate-secret`),
  deleteWebhook: (id: string) => api.delete(`/admin/webhooks/${id}`),
  testWebhook: (id: string) => api.post<WebhookTestResult>(`/admin/webhooks/${id}/test`),
  deliveries: (id: string, signal?: AbortSignal) => api.get<WebhookDeliveriesResponse>(`/admin/webhooks/${id}/deliveries`, undefined, signal),
};
