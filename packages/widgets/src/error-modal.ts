import { getConfig } from './store';
import { t } from './i18n';
import { escapeHtml } from './util';

const modalStyles = `
.saas-modal-overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.7); z-index: 99999; display: flex; justify-content: center; align-items: center; }
.saas-modal { background: #2a2e33; border: 1px solid #3a3f44; border-radius: 12px; padding: 2rem; max-width: 520px; width: 90%; max-height: 90vh; overflow-y: auto; font-family: 'Source Sans Pro', -apple-system, BlinkMacSystemFont, sans-serif; color: #d1d5db; }
.saas-modal h3 { color: #fff; font-size: 1.2rem; margin-bottom: 1rem; }
.saas-modal p { font-size: 0.9rem; line-height: 1.6; margin-bottom: 0.75rem; }
.saas-modal a { color: #818cf8; text-decoration: none; }
.saas-modal a:hover { color: #a5b4fc; }
.saas-modal-actions { display: flex; gap: 0.75rem; justify-content: flex-end; margin-top: 1.5rem; }
.saas-modal-btn { display: inline-block; padding: 0.5rem 1rem; border-radius: 6px; font-size: 0.85rem; font-weight: 600; cursor: pointer; border: none; transition: all 0.2s; text-align: center; color: #fff; font-family: inherit; }
.saas-modal-btn-outline { background: transparent; color: #e5e7eb; border: 1px solid #3a3f44; }
.saas-modal-btn-outline:hover { border-color: #4F46E5; color: #4F46E5; }
.saas-modal-btn-primary { background: #4F46E5; color: #fff; }
.saas-modal-btn-primary:hover { background: #4338CA; }
.saas-modal-btn-danger { background: #DC2626; color: #fff; }
.saas-modal-btn-danger:hover { background: #B91C1C; }
.saas-error-icon { display: flex; justify-content: center; margin-bottom: 1rem; }
.saas-error-icon svg { width: 48px; height: 48px; color: #DC2626; }
`;

let styleInjected = false;

function injectStyles() {
  if (styleInjected) return;
  const style = document.createElement('style');
  style.textContent = modalStyles;
  document.head.appendChild(style);
  styleInjected = true;
}

export function showErrorModal(message?: string): void {
  injectStyles();

  const config = getConfig();
  // Both values are rendered into innerHTML below; escape them. `message` is a
  // server-provided string and `supportEmail` is app-configured (semi-trusted).
  const supportEmail = escapeHtml(config?.supportEmail || 'support@example.com');
  const safeMessage = message ? escapeHtml(message) : '';

  const overlay = document.createElement('div');
  overlay.className = 'saas-modal-overlay';
  overlay.innerHTML = `
    <div class="saas-modal">
      <div class="saas-error-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="12" y1="8" x2="12" y2="12"></line>
          <line x1="12" y1="16" x2="12.01" y2="16"></line>
        </svg>
      </div>
      <h3>${t('error.title')}</h3>
      <p>${safeMessage || t('error.generic')}</p>
      <p style="font-size:0.85rem;color:#9ca3af;">${t('error.support')} <a href="mailto:${supportEmail}">${supportEmail}</a></p>
      <div class="saas-modal-actions">
        <button class="saas-modal-btn saas-modal-btn-primary" id="saas-error-close">${t('error.close')}</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const closeBtn = overlay.querySelector('#saas-error-close') as HTMLButtonElement;

  function cleanup() { overlay.remove(); }

  closeBtn.addEventListener('click', cleanup);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) cleanup();
  });
}

export function showConfirmModal(options: {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  danger?: boolean;
}): Promise<void> {
  injectStyles();

  return new Promise((resolve, reject) => {
    const overlay = document.createElement('div');
    overlay.className = 'saas-modal-overlay';
    const btnClass = options.danger ? 'saas-modal-btn-danger' : 'saas-modal-btn-primary';
    overlay.innerHTML = `
      <div class="saas-modal">
        <h3>${options.title}</h3>
        <p>${options.message}</p>
        <div class="saas-modal-actions">
          <button class="saas-modal-btn saas-modal-btn-outline" id="saas-confirm-cancel">${options.cancelLabel}</button>
          <button class="saas-modal-btn ${btnClass}" id="saas-confirm-ok">${options.confirmLabel}</button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    const confirmBtn = overlay.querySelector('#saas-confirm-ok') as HTMLButtonElement;
    const cancelBtn = overlay.querySelector('#saas-confirm-cancel') as HTMLButtonElement;

    function cleanup() { overlay.remove(); }

    confirmBtn.addEventListener('click', () => { cleanup(); resolve(); });
    cancelBtn.addEventListener('click', () => { cleanup(); reject(new Error('cancelled')); });
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) { cleanup(); reject(new Error('cancelled')); }
    });
  });
}
