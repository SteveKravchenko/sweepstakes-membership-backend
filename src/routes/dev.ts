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
  return routes;
}
