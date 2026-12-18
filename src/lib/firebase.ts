import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  sendPasswordResetEmail,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const firebaseAuth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();
googleAuthProvider.setCustomParameters({ prompt: 'select_account' });

export async function signInWithGoogle() {
  try {
    return await signInWithPopup(firebaseAuth, googleAuthProvider);
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code || '';
    if (
      code === 'auth/popup-blocked' ||
      code === 'auth/operation-not-supported-in-this-environment'
    ) {
      await signInWithRedirect(firebaseAuth, googleAuthProvider);
      return null;
    }
    throw err;
  }
}

export const resolveGoogleRedirectResult = () => getRedirectResult(firebaseAuth);
export const sendFirebasePasswordReset = (email: string) =>
  sendPasswordResetEmail(firebaseAuth, email);
export const signOutFirebase = () => signOut(firebaseAuth);
