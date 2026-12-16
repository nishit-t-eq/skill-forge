import type { SessionUser } from '@skillforge/shared';
import { create } from 'zustand';

export type AuthStatus = 'unknown' | 'authenticated' | 'anonymous';

interface AuthState {
  accessToken: string | null;
  user: SessionUser | null;
  status: AuthStatus;
  setSession: (accessToken: string, user: SessionUser) => void;
  clear: () => void;
}

/** Access token lives in memory only (never localStorage). */
export const useAuthStore = create<AuthState>((set) => ({
  accessToken: null,
  user: null,
  status: 'unknown',
  setSession: (accessToken, user) => set({ accessToken, user, status: 'authenticated' }),
  clear: () => set({ accessToken: null, user: null, status: 'anonymous' }),
}));
