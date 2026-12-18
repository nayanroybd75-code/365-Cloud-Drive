import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { isNativeShell } from './client/lib/platform.ts';
import './index.css';

if (typeof window !== 'undefined' && 'serviceWorker' in navigator && !isNativeShell()) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Ignore service worker registration errors in restricted preview sandboxes
    });
  });
}

createRoot(document.getElementById('root')!).render(<App />);
