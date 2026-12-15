import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();

export const signInWithGoogle = () => signInWithPopup(auth, googleAuthProvider);
export const logOut = () => signOut(auth);

export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Usuário não autenticado.');
  }

  const token = await user.getIdToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }
  if (typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const method = (init.method ?? 'GET').toUpperCase();
  const requestInit: RequestInit = {
    ...init,
    headers,
    cache: init.cache ?? 'no-store',
  };

  const res = await fetch(input, requestInit);

  // Retry once on transient HTML/502/503 responses during container restart or wake-up
  const ct = res.headers.get('content-type') ?? '';
  if (
    method === 'GET' &&
    (res.status === 502 || res.status === 503 || res.status === 504 || ct.includes('text/html'))
  ) {
    await new Promise((r) => setTimeout(r, 1200));
    return fetch(input, requestInit);
  }

  return res;
}

export async function readJsonSafe<T = Record<string, unknown>>(res: Response): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    if (res.status === 413) {
      throw new Error('Arquivo ou lote muito grande para o servidor (HTTP 413).');
    }
    if (/^\s*<!doctype|^\s*<html/i.test(text)) {
      throw new Error(
        `O servidor retornou HTML em vez de JSON (HTTP ${res.status}). Recarregue a página do preview (botão ↻) e clique em Tentar Novamente.`,
      );
    }
    throw new Error(
      `Resposta inesperada do servidor (HTTP ${res.status}). Tente novamente em instantes.`,
    );
  }
}
