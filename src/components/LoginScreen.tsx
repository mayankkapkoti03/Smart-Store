import { useState } from 'react';
import { Store, ShieldCheck, ArrowRight } from 'lucide-react';
import { firebaseConfigError, isFirebaseConfigured, signInWithGoogle } from '../lib/firebase.ts';

function formatFirebaseSignInError(err: unknown): string {
  const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return 'Google sign-in popup was closed before completing login. Please try again.';
  }
  if (code === 'auth/popup-blocked') {
    return 'Sign-in popup was blocked by your browser. Please allow popups for this site and try again.';
  }
  if (code === 'auth/unauthorized-domain') {
    return 'This app domain is not authorized in Firebase Authentication settings.';
  }
  if (code === 'auth/invalid-api-key' || code === 'auth/configuration-not-found') {
    return 'Firebase Authentication configuration is invalid or disabled for this project.';
  }
  return err instanceof Error ? err.message : 'Sign-in failed. Please try again.';
}

export function LoginScreen({ errorMessage }: { errorMessage?: string }) {
  const [loading, setLoading] = useState(false);
  const [localError, setLocalError] = useState('');

  const displayError = localError || firebaseConfigError || errorMessage || '';

  async function handleLogin() {
    setLoading(true);
    setLocalError('');
    try {
      await signInWithGoogle();
    } catch (err) {
      setLocalError(formatFirebaseSignInError(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-center items-center px-4 py-12">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-8 shadow-sm">
        <div className="flex items-center gap-3 mb-6">
          <div className="h-11 w-11 rounded-lg bg-blue-900 text-white flex items-center justify-center shrink-0">
            <Store className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-slate-900 tracking-tight">Coco Smart Store</h1>
            <p className="text-sm text-slate-500">Shop Inventory, Billing & Udhaar System</p>
          </div>
        </div>

        <div className="border-t border-slate-100 pt-6 space-y-5">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Sign in to manage your shop</h2>
            <p className="text-sm text-slate-600 mt-1">
              Use your Google account to access POS billing, live stock tracking, customer udhaar ledgers, and daily profit reports.
            </p>
          </div>

          {displayError && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700">
              {displayError}
            </div>
          )}

          <button
            type="button"
            onClick={handleLogin}
            disabled={loading || !isFirebaseConfigured}
            className="w-full inline-flex items-center justify-center gap-2.5 rounded-lg bg-blue-900 hover:bg-blue-800 disabled:opacity-60 text-white font-medium px-4 py-3 text-sm transition-colors cursor-pointer whitespace-nowrap"
          >
            <span>{loading ? 'Signing in...' : 'Continue with Google'}</span>
            <ArrowRight className="h-4 w-4" />
          </button>

          <div className="flex items-start gap-2.5 pt-2 text-xs text-slate-500">
            <ShieldCheck className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5" />
            <span>
              Protected by invite-only family access control. Only approved email addresses or the initial one-time Shop Admin setup can sign in.
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
