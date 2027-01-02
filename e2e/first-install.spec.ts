import { expect, test } from '@playwright/test';

test('keeps an Attachment decision under the pointer when offline setup finishes', async ({
  page,
}) => {
  // Delay the real first install until the pointer is already down.
  await page.addInitScript(() => {
    const container = navigator.serviceWorker;
    const register = container.register.bind(container);
    const ready = new Promise<void>((resolve) => {
      window.addEventListener('start-install', () => resolve(), { once: true });
    });
    container.register = async (...args) => {
      await ready;
      return register(...args);
    };
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Envelopes', exact: true }).click();
  await page.getByLabel('Add Attachment candidates').setInputFiles({
    buffer: Buffer.from('%PDF-synthetic'),
    mimeType: 'application/pdf',
    name: 'first-install.pdf',
  });

  const keep = page.getByRole('button', { name: 'Keep as Attachments' });
  const status = page.getByLabel('Application update status');
  await keep.hover();
  await expect(status).toHaveCount(0);
  await page.mouse.down();
  await page.evaluate(() => window.dispatchEvent(new Event('start-install')));
  await expect(status.getByText('Ready offline.')).toBeVisible();
  await page.mouse.up();

  await expect(
    page.getByRole('button', { name: 'Remove first-install.pdf' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Overview', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Review rehearsal' }),
  ).toBeEnabled();
});
