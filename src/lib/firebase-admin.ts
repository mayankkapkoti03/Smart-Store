import { initializeApp, getApps, getApp } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };

export const firebaseProjectId =
  typeof firebaseConfig?.projectId === 'string' ? firebaseConfig.projectId.trim() : '';

export const isFirebaseAdminConfigured =
  Boolean(firebaseProjectId) && firebaseProjectId !== 'remixed-project-id';

let adminAuthInstance: Auth | null = null;

if (isFirebaseAdminConfigured) {
  const adminApp = getApps().length
    ? getApp()
    : initializeApp({
        projectId: firebaseProjectId,
      });
  adminAuthInstance = getAuth(adminApp);
} else {
  console.error(
    'Firebase Admin SDK is not initialized: firebase-applet-config.json has a missing or placeholder projectId.'
  );
}

export const adminAuth = adminAuthInstance;
