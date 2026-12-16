import { LoaderCircle } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { refreshSession } from '@/lib/apiClient';

/**
 * Google sign-in lands here. The server has already set the refresh cookie; no token is in the URL.
 * We exchange the cookie for an access token, or bounce to /login with the error code.
 */
export function AuthCallbackPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const error = params.get('error');
    if (error) {
      navigate(`/login?error=${encodeURIComponent(error)}`, { replace: true });
      return;
    }
    void refreshSession().then((session) => {
      navigate(session ? '/' : '/login?error=google_failed', { replace: true });
    });
  }, [params, navigate]);

  return <FullPageSpinner label="Completing sign-in…" />;
}

export function FullPageSpinner({ label }: { label: string }) {
  return (
    <div role="status" className="flex min-h-screen items-center justify-center gap-2 bg-app text-fg-secondary">
      <LoaderCircle size={18} className="animate-spin" aria-hidden="true" />
      {label}
    </div>
  );
}
