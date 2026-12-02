import { expect } from 'e2e';
import { test } from './fixtures.ts';

test('reporting a bug opens a GitHub issue', async ({ app, screen, services }) => {
  await app.open('/');
  await screen.getByRole('textbox', { name: 'Title' }).fill('Checkout fails');
  await screen.getByRole('button', { name: 'Report bug' }).click();
  await expect(screen.getByRole('heading', { name: 'Thanks for the report' })).toBeVisible();

  const response = await fetch(`${services.github.url}/repos/octocat/hello-world/issues`, {
    headers: { authorization: `Bearer ${services.github.token}` },
  });

  expect(await response.json()).toEqual([expect.objectContaining({ title: 'Checkout fails' })]);
});
