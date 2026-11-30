import { baseStyles } from '../styles';
import { getCredits, isLoading, subscribe } from '../store';
import { escapeHtml } from '../util';

export class SaasCreditBalance extends HTMLElement {
  private shadow: ShadowRoot;
  private unsubscribe?: () => void;

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: 'open' });
  }

  static get observedAttributes() {
    return ['type'];
  }

  connectedCallback() {
    this.render();
    this.unsubscribe = subscribe(() => this.render());
  }

  disconnectedCallback() {
    this.unsubscribe?.();
  }

  attributeChangedCallback() {
    if (this.isConnected) this.render();
  }

  private render() {
    const typeId = this.getAttribute('type');
    if (!typeId) { this.shadow.innerHTML = ''; return; }

    const extraStyles = `
        :host { display: block; }
        .balance-row { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 0.25rem; }
        .balance-label { color: var(--saas-text-muted); font-size: 0.85rem; }
        .balance-value { font-size: 1.5rem; font-weight: 700; }
    `;

    // Derive label from type ID: "basic-credits" -> "Basic Credits"
    const label = escapeHtml(typeId.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '));

    if (isLoading()) {
      this.shadow.innerHTML = `
        <style>${baseStyles}${extraStyles}</style>
        <div class="balance-row">
          <span class="balance-label">${label}</span>
          <span class="spinner-inline"><div class="spinner spinner-sm"></div></span>
        </div>
      `;
      return;
    }

    const credits = getCredits();
    const ct = credits?.creditTypes?.find(c => c.creditTypeId === typeId);
    const balance = ct?.totalBalance || 0;

    // Use purple for premium, white for others
    const color = typeId.includes('premium') ? '#c084fc' : 'var(--saas-white)';

    this.shadow.innerHTML = `
      <style>${baseStyles}${extraStyles}</style>
      <div class="balance-row">
        <span class="balance-label">${label}</span>
        <span class="balance-value" style="color:${color};">${balance.toLocaleString()}</span>
      </div>
    `;
  }
}
