import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, setPersistence, browserLocalPersistence } from 'firebase/auth';

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || 'AIzaSyClDfWMqSrebaoozdViod1aVZM3-M4b6Uw',
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || 'dealshub-users.firebaseapp.com',
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || 'dealshub-users',
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || 'dealshub-users.firebasestorage.app',
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || '224738726520',
  appId: import.meta.env.VITE_FIREBASE_APP_ID || '1:224738726520:web:5d5ec04648f15209cdd38d'
};

// Check configuration defensively
const isConfigured = !!firebaseConfig.apiKey && firebaseConfig.apiKey !== 'undefined';

let app: any = null;
let auth: any = null;
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({
  prompt: 'select_account'
});
googleProvider.addScope('email');
googleProvider.addScope('profile');

if (isConfigured) {
  try {
    app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
    auth = getAuth(app);
    // Explicitly set persistence so auth persists across mobile tab changes and redirects
    setPersistence(auth, browserLocalPersistence).catch((err) => {
      console.warn('Firebase setPersistence warning:', err);
    });
  } catch (error) {
    console.error('Firebase client initialization failed:', error);
  }
}

export { app, auth, googleProvider, isConfigured };
