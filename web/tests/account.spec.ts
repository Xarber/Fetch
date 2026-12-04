// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';

test('restored account session, settings and sign-out at phone width', async ({ browser }) => {
 const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
 const page = await context.newPage();
 let authenticated = true;
 await page.route('**/api/v1/**', async route => {
  const request = route.request();
  const path = new URL(request.url()).pathname.replace('/api/v1/', '');
  if (path === 'account/xcenter/available') return route.fulfill({ json: { available: true } });
  if (path === 'account/xcenter/sign-in-mode') return route.fulfill({ json: { xcenter_only: true } });
  if (!authenticated) return route.fulfill({ status: 401, json: { detail: 'Sign in again' } });
  expect(request.headers()['x-fetch-web']).toBe('1');
  expect(request.headers()['authorization']).toBeUndefined();
  switch (path) {
   case 'auth/session': return route.fulfill({ json: { connected: true } });
   case 'downloads': return route.fulfill({ json: [] });
   case 'status': return route.fulfill({ json: { storage: { free: 5000 }, worker_online: true } });
   case 'account/xcenter': return route.fulfill({ json: { linked: true, name: 'Test account', username: 'test-account', has_picture: true, client_id:'fixture-client', can_sync: true, settings: true, stays_signed_in: true } });
   case 'account/xcenter/photo': return route.fulfill({ json: { type:'image/png', content:readFileSync('web/xcenter/xcenter-id-mark.png').toString('base64') } });
   case 'account/xcenter/presets': return route.fulfill({ json: { cursor:null,more_to_sync:false } });
   case 'account/xcenter/preferences': return route.fulfill({ json: { revision: 1, preferences: { default_preset: 'audio' } } });
   case 'auth/logout':
    authenticated = false;
    return route.fulfill({ status: 204 });
   default: return route.fulfill({ status: 404, json: {} });
  }
 });
 await page.goto('http://127.0.0.1:8787/#settings');
 await expect(page.getByRole('heading',{name:'Test account'})).toBeVisible();
 await expect(page.locator('xcenter-account-overview section').getByText('@test-account')).toBeVisible();
 await expect(page.locator('xcenter-account-overview')).toHaveCount(1);
 await expect.poll(()=>page.locator('xcenter-account-overview .identity img').evaluateAll(images=>images.some(img=>(img as HTMLImageElement).complete&&(img as HTMLImageElement).naturalWidth>0))).toBe(true);
 await page.getByRole('button',{name:'Manage account & data →'}).click();
 await expect(page.getByRole('heading',{name:'Sync settings'})).toBeVisible();
 await page.getByRole('button', { name: 'Use account settings' }).click();
 await expect(page.getByLabel('Default format')).toHaveValue('audio');
 await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
 await page.getByRole('button', { name: 'Sign out', exact: true }).click();
 await expect(page.getByRole('button',{name:'Continue with X-Center ID'})).toBeVisible();
 await page.reload();
 await expect(page.getByRole('button',{name:'Continue with X-Center ID'})).toBeVisible();
 await context.close();
});

test('managed workspace offers only X-Center ID sign-in', async ({ page }) => {
 await page.route('**/api/v1/account/xcenter/sign-in-mode', route => route.fulfill({ json: { xcenter_only: true } }));
 await page.route('**/api/v1/account/xcenter/signin', route => route.fulfill({ status: 503, json: {} }));
 await page.goto('/#app');
 const signIn = page.getByRole('button', { name: 'Sign in with X-Center ID', exact: true });
 await expect(signIn).toHaveCount(1);
 await signIn.click();
 await expect(page.getByText('Could not start X-Center ID sign-in.')).toBeVisible();
 await expect(page.getByRole('dialog')).not.toBeVisible();
});
