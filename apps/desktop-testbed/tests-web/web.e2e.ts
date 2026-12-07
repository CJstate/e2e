import { expect, test } from 'e2e';

test.describe('web content in Chrome', () => {
  test('fills and submits a form', async ({ app, screen }) => {
    await app.open();
    await screen.getByRole('textbox', 'Username').fill('ada');
    await screen.getByRole('textbox', 'Password').fill('hunter2');
    await screen.getByRole('combobox', 'Plan').selectOption('Pro');
    // A number input that holds a value: Chromium clears it when a number is written.
    await screen.getByRole('spinbutton', 'Age').fill('42');
    await screen.getByRole('checkbox', 'Accept terms').check();
    // Thirty unnamed <div>s deep, past what maxDepth reaches when wrappers count.
    await screen.getByRole('button', 'Sign in').tap();
    await expect(screen.getByText('Signed in as ada with 7 chars, plan Pro, age 42, terms')).toBeVisible();
  });

  test('chooses options twice in a row, in a group, and a blank one', async ({ app, screen }) => {
    await app.open();
    // Chromium keeps the menu open after a choice: the second select would press into it.
    await screen.getByRole('combobox', 'Plan').selectOption('Pro');
    await screen.getByRole('combobox', 'Plan').selectOption('Team');
    await expect(screen.getByRole('combobox', 'Plan')).toHaveValue('Team');
    await screen.getByRole('combobox', 'Region').selectOption('Warsaw');
    await expect(screen.getByRole('combobox', 'Region')).toHaveValue('Warsaw');
    await screen.getByRole('combobox', 'Color').selectOption('Red');
    await screen.getByRole('combobox', 'Color').selectOption('');
    await expect(screen.getByRole('combobox', 'Color')).toHaveValue('');
  });

  test('fills a fractional number and a range', async ({ app, screen }) => {
    await app.open();
    // Chromium keeps the number as a 32-bit float: 1.23 reads back as 1.2300000190734863.
    await screen.getByRole('spinbutton', 'Price').fill('1.23');
    await screen.getByRole('slider', 'Volume').fill('11');
    await expect(screen.getByRole('slider', 'Volume')).toHaveValue('11');
    // A step of 0.1 reaches 0.3 as the 32-bit float 0.30000001192092896.
    await screen.getByRole('slider', 'Balance').fill('0.3');
  });

  test('finds an HTML id the browser toolbar also uses', async ({ app, screen }) => {
    await app.open();
    await screen.getByTestId('reload').tap();
    await expect(screen.getByText('Reloaded')).toBeVisible();
  });

  test('screenshots the page with every password field masked', async ({ app, screen }) => {
    await app.open();
    await expect(screen.getByRole('textbox', 'Shadow PIN')).toBeVisible();
    await expect(screen.getByRole('textbox', 'Frame PIN')).toBeVisible();
    // Refused unless the read places the page's, the closed shadow root's, and the frame's password fields.
    await app.screenshot('masked');
  });
});
