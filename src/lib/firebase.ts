import { initializeApp, getApps, getApp, type FirebaseApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, type Auth } from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };

const projectId = typeof firebaseConfig?.projectId === 'string' ? firebaseConfig.projectId.trim() : '';
const apiKey = typeof firebaseConfig?.apiKey === 'string' ? firebaseConfig.apiKey.trim() : '';
const authDomain =
  typeof firebaseConfig?.authDomain === 'string' ? firebaseConfig.authDomain.trim() : '';
const appId = typeof firebaseConfig?.appId === 'string' ? firebaseConfig.appId.trim() : '';

export const isFirebaseConfigured = Boolean(
  projectId &&
    apiKey &&
    authDomain &&
    appId &&
    projectId !== 'remixed-project-id'
);

export const firebaseConfigError = isFirebaseConfigured
  ? ''
  : 'Firebase client configuration in firebase-applet-config.json is missing or incomplete.';

let app: FirebaseApp | null = null;
let authInstance: Auth | null = null;

if (isFirebaseConfigured) {
  app = getApps().length ? getApp() : initializeApp(firebaseConfig);
  authInstance = getAuth(app);
}

export const auth = authInstance as Auth;
export const googleAuthProvider = new GoogleAuthProvider();
googleAuthProvider.setCustomParameters({ prompt: 'select_account' });

export const signInWithGoogle = () => {
  if (!authInstance) {
    return Promise.reject(new Error(firebaseConfigError));
  }
  return signInWithPopup(authInstance, googleAuthProvider);
};

export const logOut = async () => {
  if (!authInstance) return;
  await signOut(authInstance);
};

export async function refreshIdToken(): Promise<string | null> {
  if (!authInstance) return null;
  await authInstance.authStateReady();
  const user = authInstance.currentUser;
  if (!user) return null;
  return user.getIdToken(true);
}

export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  if (!authInstance) {
    throw new Error(firebaseConfigError);
  }
  await authInstance.authStateReady();
  const user = authInstance.currentUser;
  if (!user) {
    throw new Error('User must be signed in.');
  }

  const sendWithToken = async (forceRefresh: boolean): Promise<Response> => {
    const token = await user.getIdToken(forceRefresh);
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (typeof init.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return fetch(input, { ...init, headers });
  };

  const response = await sendWithToken(false);
  // On 401 (expired/stale ID token), force-refresh once and retry once (never loop, never retry 403)
  if (response.status === 401) {
    try {
      return await sendWithToken(true);
    } catch {
      return response;
    }
  }
  return response;
}
