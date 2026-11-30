import { z } from 'zod';

/**
 * An app's theme, as every entry point validates it.
 *
 * The colours are rendered into a `<style>` block on the login page, the
 * consent gate and the account selector, so they are restricted to real CSS
 * colour forms — hex, `rgb()`/`hsl()`, or a colour name. `escapeHtml` alone
 * leaves `}` and `;` standing, which is exactly what a CSS injection needs.
 * This used to be checked on `PUT /:appId/theme` only; a registration and the
 * gateway's internal tenant route took any string (audit F-15). One schema,
 * three entry points.
 */
export const cssColor = z
  .string()
  .max(64)
  .refine(
    (v) =>
      /^#[0-9a-fA-F]{3,8}$/.test(v) ||
      /^(rgb|rgba|hsl|hsla)\([0-9.,%\s/]+\)$/i.test(v) ||
      /^[a-zA-Z]{1,30}$/.test(v),
    { message: 'Invalid color (use hex, rgb()/hsl(), or a named color)' },
  );

/**
 * An absolute http(s) URL. `z.string().url()` accepts any scheme, and a
 * `javascript:` logo URL is a script on the login page.
 */
export const httpUrl = z
  .string()
  .max(2048)
  .refine((v) => /^https?:\/\/[^\s/?#]+/i.test(v), { message: 'must be an absolute http(s) URL' });

export const themeDeclarationSchema = z
  .object({
    primaryColor: cssColor.optional(),
    secondaryColor: cssColor.optional(),
    backgroundColor: cssColor.optional(),
    logoUrl: httpUrl.optional(),
    faviconUrl: httpUrl.optional(),
    displayName: z.string().max(255).optional(),
    supportEmail: z.string().email().optional(),
    customCss: z.string().max(50_000, 'Custom CSS must be under 50,000 characters').optional(),
  })
  .strict();

export type ThemeDeclaration = z.infer<typeof themeDeclarationSchema>;
