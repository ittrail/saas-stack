/**
 * The widgets' shadow-DOM styles.
 *
 * An app reaches in two ways, both a CONTRACT (docs/widgets.md § 13.7):
 *  - the `--saas-theme-*` custom properties below, set on `:root` or on the
 *    element, which inherit through the shadow boundary;
 *  - the `part` names on the catalogue (`card`, `card-current`,
 *    `card-featured`, `card-once`, `tier-name`, `price`, `price-unit`,
 *    `price-sub`, `saving`, `cycle-switch`, `features`, `button`,
 *    `button-primary`), styled from outside with `saas-pricing::part(card)`.
 *
 * `--saas-theme-radius` is read with each element's own fallback, so an app
 * that sets nothing keeps today's 6 px buttons and 8/12 px cards.
 */
export const baseStyles = `
:host {
  --saas-font: var(--saas-theme-font, 'Source Sans Pro', -apple-system, BlinkMacSystemFont, sans-serif);
  --saas-heading-font: var(--saas-theme-heading-font, var(--saas-font));
  --saas-primary: var(--saas-theme-primary, #4F46E5);
  --saas-primary-hover: var(--saas-theme-primary-hover, #4338CA);
  --saas-bg: var(--saas-theme-bg, #1b1f22);
  --saas-card-bg: var(--saas-theme-card-bg, #2a2e33);
  --saas-border: var(--saas-theme-border, #3a3f44);
  --saas-text: var(--saas-theme-text, #d1d5db);
  --saas-text-muted: var(--saas-theme-text-muted, #6b7280);
  --saas-text-light: var(--saas-theme-text-light, #9ca3af);
  --saas-white: var(--saas-theme-white, #fff);
  --saas-success: var(--saas-theme-success, #059669);
  --saas-warning: var(--saas-theme-warning, #D97706);
  --saas-danger: var(--saas-theme-danger, #DC2626);

  display: block;
  font-family: var(--saas-font);
  color: var(--saas-text);
  line-height: 1.6;
}

*, *::before, *::after {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}

a { color: #818cf8; text-decoration: none; }
a:hover { color: #a5b4fc; }

h1 { font-size: 2rem; font-weight: 700; color: var(--saas-white); margin-bottom: 0.5rem; }
h2 { font-size: 1.4rem; font-weight: 600; color: var(--saas-white); margin-bottom: 0.75rem; }
h3 { font-size: 1.1rem; font-weight: 600; color: var(--saas-white); margin-bottom: 0.5rem; }
h1, h2, h3 { font-family: var(--saas-heading-font); }
p { line-height: 1.6; margin-bottom: 1rem; }

.btn { display: inline-block; padding: 0.7rem 1.4rem; border-radius: var(--saas-theme-radius, 6px); font-size: 0.9rem; font-weight: 600; cursor: pointer; border: none; transition: all 0.2s; text-align: center; color: var(--saas-white); font-family: inherit; }
.btn-primary { background: var(--saas-primary); color: var(--saas-white); }
.btn-primary:hover { background: var(--saas-primary-hover); color: var(--saas-white); }
.btn-outline { background: transparent; color: #e5e7eb; border: 1px solid var(--saas-border); }
.btn-outline:hover { border-color: var(--saas-primary); color: var(--saas-primary); }
.btn-sm { padding: 0.5rem 1rem; font-size: 0.85rem; }
.btn-danger { background: var(--saas-danger); color: var(--saas-white); }
.btn-danger:hover { background: #B91C1C; }
.btn-warning { background: var(--saas-warning); color: var(--saas-white); }
.btn-warning:hover { background: #B45309; }
.btn-block { display: block; width: 100%; }
.btn:disabled { opacity: 0.4; cursor: not-allowed; }
.btn-static { cursor: default; opacity: 0.5; }
.btn-static:hover { border-color: var(--saas-border); color: #e5e7eb; }
.btn-lifetime { opacity: 0.75; }

.card { background: var(--saas-card-bg); border: 1px solid var(--saas-border); border-radius: var(--saas-theme-radius, 8px); padding: 1.5rem; margin-bottom: 1rem; }

.grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1.25rem; }
@media (max-width: 768px) { .grid-3 { grid-template-columns: 1fr; } }

/* One card per product variant: as many to a row as fit, never stretched wider than a card reads well. */
.pricing-grid { display: flex; flex-wrap: wrap; justify-content: center; align-items: stretch; gap: 1.25rem; }
.pricing-grid > .pricing-card { flex: 1 1 200px; max-width: 340px; }

.pricing-card { display: flex; flex-direction: column; background: var(--saas-card-bg); border: 1px solid var(--saas-border); border-radius: var(--saas-theme-radius, 12px); padding: 1.75rem 1.25rem; text-align: center; transition: border-color 0.2s; }
.pricing-card.featured { border-color: var(--saas-primary); }
.pricing-card.current { border-color: var(--saas-success); }
.pricing-card h3 { font-size: 1.3rem; color: var(--saas-white); margin-bottom: 0.5rem; }
/* The switch, and under it the saving. Every card keeps the row's height, so the prices of a row of cards stay level. */
.pricing-card .cycle-row { display: flex; flex-direction: column; align-items: center; gap: 0.35rem; min-height: 1.9rem; }
.pricing-grid.with-saving .cycle-row { min-height: 3.55rem; }
/* One card to a row: nothing to keep level with, so no reserved space. */
@media (max-width: 480px) {
  .pricing-grid.with-saving .cycle-row { min-height: 0; }
  .pricing-card .cycle-row:empty { display: none; }
}
.pricing-card .price { display: flex; flex-wrap: wrap; justify-content: center; align-items: baseline; column-gap: 0.35rem; font-size: 2.1rem; font-weight: 700; line-height: 1.2; color: var(--saas-white); margin: 0.75rem 0 0.25rem; }
.pricing-card .price-unit { font-size: 1rem; font-weight: 600; color: var(--saas-text-light); }
.pricing-card .price-sub { font-size: 0.85rem; color: var(--saas-text-muted); margin-bottom: 1rem; }
.pricing-card ul { list-style: none; text-align: left; margin: 1rem 0 1.25rem; }
.pricing-card li { padding: 0.35rem 0; color: var(--saas-text-light); font-size: 0.9rem; }
.pricing-card li::before { content: "\\2713  "; color: var(--saas-primary); font-weight: bold; }
.pricing-card .card-actions { margin-top: auto; display: flex; flex-direction: column; gap: 0.5rem; }
.pricing-card .card-actions .btn { padding-left: 0.75rem; padding-right: 0.75rem; }

/* A card's own monthly/yearly switch, for a tier sold both ways. */
.cycle-switch { display: inline-flex; padding: 3px; gap: 2px; background: var(--saas-bg); border: 1px solid var(--saas-border); border-radius: var(--saas-theme-radius, 99px); }
.cycle-opt { font-family: inherit; font-size: 0.8rem; font-weight: 600; padding: 0.25rem 0.7rem; border: none; border-radius: var(--saas-theme-radius, 99px); background: transparent; color: var(--saas-text-light); cursor: pointer; transition: background 0.2s, color 0.2s; }
.cycle-opt:hover { color: var(--saas-white); }
.cycle-opt.active { background: var(--saas-primary); color: var(--saas-white); }
.cycle-opt:focus-visible { outline: 2px solid var(--saas-primary); outline-offset: 2px; }
.cycle-fixed { font-size: 0.8rem; font-weight: 600; color: var(--saas-text-light); padding: 0.25rem 0.7rem; border: 1px solid var(--saas-border); border-radius: var(--saas-theme-radius, 99px); }

.preselect { display: flex; gap: 0.75rem; align-items: center; flex-wrap: wrap; justify-content: space-between; }
.preselect-actions { display: flex; gap: 0.5rem; }

.credit-pack { background: var(--saas-card-bg); border: 1px solid var(--saas-border); border-radius: var(--saas-theme-radius, 8px); padding: 1.5rem; text-align: center; transition: border-color 0.2s; }
.credit-pack:hover { border-color: var(--saas-primary); }
.credit-pack .amount { font-size: 1.4rem; font-weight: 700; color: var(--saas-white); }
.credit-pack .pack-desc { color: var(--saas-text-light); font-size: 0.85rem; margin: 0.25rem 0; }
.credit-pack .price { color: var(--saas-text-light); margin: 0.5rem 0 1rem; }

.badge { display: inline-block; padding: 0.2rem 0.6rem; border-radius: 99px; font-size: 0.7rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; vertical-align: middle; margin-left: 0.5rem; }
.badge-free { background: #374151; color: var(--saas-text-light); }
.badge-active { background: #064e3b; color: #34d399; }
.badge-current { background: #1e3a5f; color: #60a5fa; }
.badge-annual { background: #3b0764; color: #c084fc; }

.alert { padding: 1rem 1.25rem; border-radius: 8px; margin-bottom: 1.25rem; font-size: 0.9rem; line-height: 1.5; }
.alert-info { background: #172554; border: 1px solid #1e40af; color: #93c5fd; }

.save-badge { background: var(--saas-success); color: var(--saas-white); padding: 0.15rem 0.5rem; border-radius: 99px; font-size: 0.7rem; font-weight: 600; white-space: nowrap; }

.section { margin-bottom: 2.5rem; }
.text-muted { color: var(--saas-text-muted); }
.text-center { text-align: center; }
.text-sm { font-size: 0.85rem; }
.mt { margin-top: 1rem; }

.spinner-container { display: flex; justify-content: center; align-items: center; padding: 2rem; }
.spinner-inline { display: inline-flex; align-items: center; gap: 0.5rem; }
.spinner { width: 24px; height: 24px; border: 3px solid var(--saas-border); border-top-color: var(--saas-primary); border-radius: 50%; animation: saas-spin 0.7s linear infinite; }
.spinner-sm { width: 16px; height: 16px; border-width: 2px; }
.spinner-lg { width: 36px; height: 36px; border-width: 4px; }
@keyframes saas-spin { to { transform: rotate(360deg); } }

table { width: 100%; border-collapse: collapse; }
th { text-align: left; padding: 0.6rem 0.75rem; font-size: 0.75rem; color: var(--saas-text-muted); text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 1px solid var(--saas-border); }
td { padding: 0.6rem 0.75rem; border-bottom: 1px solid var(--saas-card-bg); font-size: 0.9rem; }
`;
