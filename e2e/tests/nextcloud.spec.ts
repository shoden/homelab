import { test, expect, request, type APIRequestContext, type Page } from '@playwright/test';

const user = process.env.NEXTCLOUD_TEST_USER;
const password = process.env.NEXTCLOUD_TEST_PASSWORD;

test.skip(!user || !password, 'NEXTCLOUD_TEST_USER / NEXTCLOUD_TEST_PASSWORD are not set');

function davContext(baseURL: string | undefined): Promise<APIRequestContext> {
  return request.newContext({ baseURL, httpCredentials: { username: user!, password: password! } });
}

const davRoot = () => `/remote.php/dav/files/${encodeURIComponent(user!)}`;

// Logs in as the test account and opens the Files app
async function logIn(page: Page) {
  await page.goto('/login');
  await page.locator('input[name="user"]').fill(user!);
  await page.locator('input[name="password"]').fill(password!);
  await page.locator('button[type="submit"]').click();
  // Fail at once, with the reason, if Nextcloud rejects the login (no account yet, or another password)
  const rejected = page.getByText(/wrong (login|username|account) or password/i);
  const deadline = Date.now() + 30_000;
  // Nextcloud lands on its Dashboard after login (the default app), so any /apps/... page means logged in
  while (!/\/apps\//.test(page.url())) {
    if (await rejected.isVisible()) {
      throw new Error(
        `Nextcloud rejected the login of '${user}': the account does not exist yet or has another password ` +
          '(deploy.yml creates it; run with -e e2e_reset_password=true after changing NEXTCLOUD_TEST_PASSWORD).',
      );
    }
    if (Date.now() > deadline) throw new Error(`The login did not finish; still at ${page.url()}`);
    await page.waitForTimeout(250);
  }
  // open the Files app explicitly and wait for its list (or the empty-folder message) to render
  await page.goto('/apps/files/');
  await expect(page.locator('[data-cy-files-list], .files-list, [data-cy-files-content]').first()).toBeVisible();
}

// Logs in as the test account, uploads a small file through the Files app, checks it really arrived
// (WebDAV) and deletes it again, so every run leaves the account as it found it.
test('log in, upload a file and delete it', async ({ page, baseURL }) => {
  const fileName = `e2e-${Date.now()}.txt`;
  const content = `deployed ${new Date().toISOString()}`;
  const dav = await davContext(baseURL);
  const davPath = `${davRoot()}/${fileName}`;

  try {
    await test.step('log in', () => logIn(page));

    await test.step('upload a file through the Files app', async () => {
      // the Files app keeps a hidden file input; the folder-upload input is the one with webkitdirectory
      await page
        .locator('input[type="file"]:not([webkitdirectory])')
        .first()
        .setInputFiles({ name: fileName, mimeType: 'text/plain', buffer: Buffer.from(content) });
      await expect(
        page.locator(`[data-cy-files-list-row-name="${fileName}"]`).or(page.getByText(fileName, { exact: true })).first(),
      ).toBeVisible();
    });

    await test.step('the file is stored on the server (WebDAV)', async () => {
      await expect
        .poll(async () => (await dav.get(davPath)).status(), { message: 'file not found over WebDAV' })
        .toBe(200);
      expect(await (await dav.get(davPath)).text()).toBe(content);
    });
  } finally {
    await test.step('delete the file', async () => {
      const res = await dav.delete(davPath);
      expect([204, 404]).toContain(res.status());
      await dav.dispose();
    });
  }
});

// The dates of one item over WebDAV, in Unix seconds
async function davDates(dav: APIRequestContext, path: string): Promise<{ mtime: number; ctime: number }> {
  const res = await dav.fetch(path, {
    method: 'PROPFIND',
    headers: { Depth: '0', 'Content-Type': 'application/xml' },
    data:
      '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:nc="http://nextcloud.org/ns">' +
      '<d:prop><d:getlastmodified/><nc:creation_time/></d:prop></d:propfind>',
  });
  expect(res.status(), `PROPFIND ${path}`).toBe(207);
  const xml = await res.text();
  const mtime = Date.parse(/<d:getlastmodified>([^<]+)</.exec(xml)?.[1] ?? '') / 1000;
  const ctime = Number(/<nc:creation_time>([^<]+)</.exec(xml)?.[1] ?? NaN);
  return { mtime, ctime };
}

// Sets both dates of one item over WebDAV (what the app does too)
async function setDates(dav: APIRequestContext, path: string, timestamp: number) {
  const res = await dav.fetch(path, {
    method: 'PROPPATCH',
    headers: { 'Content-Type': 'application/xml' },
    data:
      '<?xml version="1.0"?><d:propertyupdate xmlns:d="DAV:" xmlns:nc="http://nextcloud.org/ns"><d:set><d:prop>' +
      `<d:lastmodified>${timestamp}</d:lastmodified><nc:creation_time>${timestamp}</nc:creation_time>` +
      '</d:prop></d:set></d:propertyupdate>',
  });
  expect(res.status(), `PROPPATCH ${path}`).toBe(207);
}

// The Reset dates app (nextcloud-apps/resetdates): a folder with a subfolder and a file in it (all three dated 2001)
// gets "Reset dates" from its actions menu, and then all three have today's dates.
test('reset the dates of a folder and its contents', async ({ page, baseURL }) => {
  test.skip(!process.env.E2E_RESET_DATES, 'the Reset dates app is not installed here (with_reset_dates_app)');
  const folder = `e2e-dates-${Date.now()}`;
  const old = 1_000_000_000; // 2001-09-09
  const dav = await davContext(baseURL);
  const paths = {
    folder: `${davRoot()}/${folder}`,
    subfolder: `${davRoot()}/${folder}/sub`,
    file: `${davRoot()}/${folder}/sub/old.txt`,
  };

  try {
    await test.step('create a folder with an old file in a subfolder (WebDAV)', async () => {
      expect((await dav.fetch(paths.folder, { method: 'MKCOL' })).status()).toBe(201);
      expect((await dav.fetch(paths.subfolder, { method: 'MKCOL' })).status()).toBe(201);
      const put = await dav.put(paths.file, {
        headers: { 'X-OC-MTime': String(old), 'X-OC-CTime': String(old) },
        data: 'old',
      });
      expect([201, 204]).toContain(put.status());
      // after the upload, which moved the folders' modification dates to now
      for (const path of [paths.subfolder, paths.folder]) await setDates(dav, path, old);
      for (const [name, path] of Object.entries(paths)) {
        expect((await davDates(dav, path)).mtime, `old modification date of the ${name}`).toBe(old);
      }
    });

    await test.step('log in', () => logIn(page));

    const started = Math.floor(Date.now() / 1000) - 60;

    await test.step('click Reset dates in the folder\'s actions menu', async () => {
      const row = page.locator(`[data-cy-files-list-row-name="${folder}"]`);
      await expect(row).toBeVisible();
      await row.locator('[data-cy-files-list-row-actions] .action-item__menutoggle').click();
      await page.locator('[data-cy-files-list-row-action="resetdates"]').click();
      // the Files app's toast "Reset dates: done" ("done" in the account's language)
      await expect(page.getByText(/^Reset dates: /)).toBeVisible();
    });

    await test.step('the folder and everything in it have new dates (WebDAV)', async () => {
      for (const [name, path] of Object.entries(paths)) {
        const dates = await davDates(dav, path);
        expect(dates.mtime, `modification date of the ${name}`).toBeGreaterThanOrEqual(started);
        expect(dates.ctime, `creation date of the ${name}`).toBeGreaterThanOrEqual(started);
      }
    });
  } finally {
    await test.step('delete the folder', async () => {
      const res = await dav.delete(paths.folder);
      expect([204, 404]).toContain(res.status());
      await dav.dispose();
    });
  }
});
