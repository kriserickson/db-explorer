import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { reportFrontendDiagnostic } from './api/client';
import './index.css';

document.addEventListener('contextmenu', (event) => event.preventDefault(), { capture: true });
window.addEventListener('error', (event) => reportFrontendDiagnostic('uncaught-error', event));
window.addEventListener('unhandledrejection', () => reportFrontendDiagnostic('unhandled-rejection'));
reportFrontendDiagnostic('ready');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
