import { getConfig } from './store';
import { t } from './i18n';
import { escapeHtml, sanitizeUrl } from './util';

const modalStyles = `
.saas-modal-overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.7); z-index: 99999; display: flex; justify-content: center; align-items: center; }
.saas-modal { background: #2a2e33; border: 1px solid #3a3f44; border-radius: 12px; padding: 2rem; max-width: 520px; width: 90%; max-height: 90vh; overflow-y: auto; font-family: 'Source Sans Pro', -apple-system, BlinkMacSystemFont, sans-serif; color: #d1d5db; }
.saas-modal h3 { color: #fff; font-size: 1.2rem; margin-bottom: 1.25rem; }
.saas-consent-item { display: flex; gap: 0.75rem; align-items: flex-start; margin-bottom: 1rem; }
.saas-consent-item:last-of-type { margin-bottom: 1.5rem; }
.saas-consent-item input[type="checkbox"] { margin-top: 3px; min-width: 18px; min-height: 18px; accent-color: #4F46E5; cursor: pointer; }
.saas-consent-item label { font-size: 0.85rem; color: #9ca3af; line-height: 1.5; cursor: pointer; }
.saas-consent-item label a { color: #818cf8; }
.saas-modal-actions { display: flex; gap: 0.75rem; justify-content: flex-end; }
.saas-modal-btn { display: inline-block; padding: 0.5rem 1rem; border-radius: 6px; font-size: 0.85rem; font-weight: 600; cursor: pointer; border: none; transition: all 0.2s; text-align: center; color: #fff; font-family: inherit; }
.saas-modal-btn-outline { background: transparent; color: #e5e7eb; border: 1px solid #3a3f44; }
.saas-modal-btn-outline:hover { border-color: #4F46E5; color: #4F46E5; }
.saas-modal-btn-primary { background: #4F46E5; color: #fff; }
.saas-modal-btn-primary:hover { background: #4338CA; }
.saas-modal-btn:disabled { opacity: 0.4; cursor: not-allowed; }
`;

let styleInjected = false;

function injectStyles() {
  if (styleInjected) return;
  const style = document.createElement('style');
  style.textContent = modalStyles;
  document.head.appendChild(style);
  styleInjected = true;
}

export function showConsentModal(): Promise<void> {
  injectStyles();

  return new Promise((resolve, reject) => {
    const config = getConfig();
    // termsUrl is app-configured (semi-trusted) and gets interpolated into an
    // <a href> by t(); sanitize the scheme then escape for the attribute.
    const termsUrl = escapeHtml(sanitizeUrl(config?.consent?.termsUrl, '/terms'));

    const overlay = document.createElement('div');
    overlay.className = 'saas-modal-overlay';
    overlay.innerHTML = `
      <div class="saas-modal">
        <h3>${t('consent.title')}</h3>
        <div class="saas-consent-item">
          <input type="checkbox" id="saas-consent-agb">
          <label for="saas-consent-agb">${t('consent.agb', { termsUrl })}</label>
        </div>
        <div class="saas-consent-item">
          <input type="checkbox" id="saas-consent-withdrawal">
          <label for="saas-consent-withdrawal">${t('consent.withdrawal')}</label>
        </div>
        <div class="saas-modal-actions">
          <button class="saas-modal-btn saas-modal-btn-outline" id="saas-consent-cancel">${t('consent.cancel')}</button>
          <button class="saas-modal-btn saas-modal-btn-primary" id="saas-consent-confirm" disabled>${t('consent.continue')}</button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    const agbCheckbox = overlay.querySelector('#saas-consent-agb') as HTMLInputElement;
    const withdrawalCheckbox = overlay.querySelector('#saas-consent-withdrawal') as HTMLInputElement;
    const confirmBtn = overlay.querySelector('#saas-consent-confirm') as HTMLButtonElement;
    const cancelBtn = overlay.querySelector('#saas-consent-cancel') as HTMLButtonElement;

    function updateBtn() {
      confirmBtn.disabled = !(agbCheckbox.checked && withdrawalCheckbox.checked);
    }

    function cleanup() {
      overlay.remove();
    }

    agbCheckbox.addEventListener('change', updateBtn);
    withdrawalCheckbox.addEventListener('change', updateBtn);

    confirmBtn.addEventListener('click', () => {
      cleanup();
      resolve();
    });

    cancelBtn.addEventListener('click', () => {
      cleanup();
      reject(new Error('cancelled'));
    });

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) {
        cleanup();
        reject(new Error('cancelled'));
      }
    });
  });
}
