// Vispector sign-in, built by vispector-ui-env from the project's test_signin.
// Do not edit: it is rebuilt when instructionsSha256 differs from Vispector's
// test_signin_sha256. Only the navigation block comes from the agent.
export const instructionsSha256 = '__INSTRUCTIONS_SHA256__';

export async function signIn({ page, context, appUrl, targetUrl }) {
  // Helpers for the navigation block.
  const url = (path) => new URL(path, appUrl).href;
  const open = (path) => page.goto(path === undefined ? String(targetUrl) : url(path));
  const visible = (locator) =>
    locator.first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
  const click = (name) =>
    page.getByRole('button', { name }).or(page.getByRole('link', { name })).first().click();
  const fill = (label, value) => page.getByLabel(label).first().fill(value);
  const getJson = async (path) => {
    const response = await page.request.get(url(path));
    return { ok: response.ok(), status: response.status(), body: await response.json().catch(() => ({})) };
  };

  /* __NAVIGATION__ */

  await open();
  if (!(await signedIn())) {
    await steps();
    let confirmed = false;
    for (let i = 0; i < 30 && !(confirmed = await signedIn()); i++) await page.waitForTimeout(500);
    if (!confirmed) throw new Error('Sign-in was not confirmed.');
  }
  await open();
}
