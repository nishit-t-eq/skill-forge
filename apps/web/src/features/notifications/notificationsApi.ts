import type { EmailStatusResponse, EmailTestResult, NotificationSettings, NotificationSettingsInput } from '@skillforge/shared';
import { api } from '@/lib/apiClient';

export const notificationKeys = {
  mine: ['notification-settings'] as const,
  emailStatus: ['admin', 'email'] as const,
};

/** Email notifications (ADR-021). */
export const notificationsApi = {
  mine: (signal?: AbortSignal) => api.get<NotificationSettings>('/my/notification-settings', undefined, signal),
  saveMine: (input: NotificationSettingsInput) => api.put<NotificationSettings>('/my/notification-settings', input),
  emailStatus: (signal?: AbortSignal) => api.get<EmailStatusResponse>('/admin/email', undefined, signal),
  sendTest: () => api.post<EmailTestResult>('/admin/email/test'),
};
