import { describe, expect, it } from 'vitest';
import { redactLoggedUrl } from './app';

describe('access log addresses', () => {
  it('keep the employee email of the training-status route out of the log (finding 5)', () => {
    expect(redactLoggedUrl('/api/v1/integrations/users/omar@skillforge.test/training-status')).toBe('/api/v1/integrations/users/[email]/training-status');
    expect(redactLoggedUrl('/api/v1/scorm/play/eyJhbGciOi.x.y/index.html')).toBe('/api/v1/scorm/play/[token]');
    expect(redactLoggedUrl('/api/v1/integrations/users/omar%40skillforge.test/training-status?x=1')).toBe('/api/v1/integrations/users/[email]/training-status');
    expect(redactLoggedUrl('/API/V1/Integrations/Users/omar@skillforge.test/Training-Status/')).toBe('/API/V1/Integrations/Users/[email]/Training-Status');
  });

  it('keep the Google code and state out, and leave other addresses as they are', () => {
    expect(redactLoggedUrl('/api/v1/auth/google/callback?code=secret&state=s')).toBe('/api/v1/auth/google/callback');
    expect(redactLoggedUrl('/api/v1/matrix/weekly?weekStart=2026-12-14')).toBe('/api/v1/matrix/weekly?weekStart=2026-12-14');
    expect(redactLoggedUrl(undefined)).toBeUndefined();
  });
});
