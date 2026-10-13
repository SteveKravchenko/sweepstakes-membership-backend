import { Hono } from 'hono';
import type { AppConfig } from '../config/env';
import { checkoutKitHtml } from '../dev/checkout-kit';

/** Development-only tools. Never mounted outside APP_ENV=development + ANET_ENV=sandbox. */
export function devToolsEnabled(config: AppConfig): boolean {
  return config.APP_ENV === 'development' && config.ANET_ENV === 'sandbox';
}

export function devRoutes(): Hono {
  const routes = new Hono();
  routes.get('/dev/checkout-kit', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Robots-Tag', 'noindex');
    return c.html(checkoutKitHtml());
  });
  // Stand-in for the website's /reset-password page (D40). The token is in the link's #fragment,
  // which the server never sees; the browser keeps it across this redirect and the kit reads
  // it. The real page is Kirill's Framer design (M3).
  routes.get('/reset-password', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.redirect('/dev/checkout-kit', 302);
  });
  return routes;
}
