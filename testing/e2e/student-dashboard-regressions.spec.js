import { test, expect } from '@playwright/test';
import { loginViaUI, loadTestUsers } from '../helpers/auth.js';

test('a short study session updates the weekly total and persists after reload', async ({ page }) => {
  await loginViaUI(page, 'student');
  const weekly = page.getByText('Study This Week', { exact: true }).locator('..');
  await expect(weekly).toContainText(/\d+ min/);
  const before = Number((await weekly.innerText()).match(/(\d+) min/)[1]);
  await page.getByLabel('Study minutes').fill('3');
  await page.getByRole('button', { name: 'Log study session' }).click();
  await expect(weekly).toContainText(`${before + 3} min`);
  await page.reload();
  await expect(weekly).toContainText(`${before + 3} min`);
  await expect(page.getByText(/\b[1-9]\d* day streak/)).toBeVisible();
});

test('profile preserves zeros and lets the student clear academic fields', async ({ page }) => {
  const { users } = loadTestUsers();
  const endpoint = (process.env.E2E_API_URL || 'http://localhost:5000/api') + '/profile/me';
  const headers = { Authorization: `Bearer ${users.student.token}` };
  const readProfile = async () => {
    const response = await page.request.get(endpoint, { headers });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).profile;
  };
  const original = await readProfile();
  try {
    await loginViaUI(page, 'student');
    await page.goto('/student/profile');
    for (const value of ['0', '']) {
      await page.getByRole('button', { name: 'Edit Profile' }).click();
      for (const label of ['GPA (out of 10)', 'Attendance (%)']) {
        await page.getByText(label, { exact: true }).locator('..').getByRole('spinbutton').fill(value);
      }
      await page.getByRole('button', { name: 'Save Changes' }).click();
      await expect(page.getByRole('button', { name: 'Edit Profile' })).toBeVisible();
      await page.reload();
      const profile = await readProfile();
      expect(profile.gpa).toBe(value === '' ? null : 0);
      expect(profile.attendanceOverall).toBe(value === '' ? null : 0);
    }
  } finally {
    const restored = await page.request.put(endpoint, {
      headers, data: { gpa: original.gpa ?? null, attendanceOverall: original.attendanceOverall ?? null },
    });
    expect(restored.ok()).toBeTruthy();
    const verified = Object.fromEntries(['gpa','attendanceOverall'].filter(k => original.academicVerification?.[k]?.verifiedBy).map(k => [k,original[k]]));
    if (Object.keys(verified).length) {
      const attest = await page.request.put(endpoint.replace(/me$/, users.student._id + '/academic-verification'), { headers: { Authorization: 'Bearer ' + users.faculty.token }, data: { values: verified } });
      expect(attest.ok()).toBeTruthy();
    }
  }
});

test('portfolio copies the configured address and offers a printable document', async ({ page, context }) => {
  const { users } = loadTestUsers();
  const endpoint = (process.env.E2E_API_URL || 'http://localhost:5000/api') + '/profile/me';
  const headers = { Authorization: `Bearer ${users.student.token}` };
  const original = (await (await page.request.get(endpoint, { headers })).json()).profile.socialLinks || {};
  const address = 'https://example.org/student-portfolio';
  try {
    expect((await page.request.put(endpoint, { headers, data: { socialLinks: { ...original, portfolio: address } } })).ok()).toBeTruthy();
    await loginViaUI(page, 'student');
    await page.goto('/student/portfolio');
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
    await page.getByRole('button', { name: 'Copy Link' }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(address);
    await page.evaluate(() => { window.print = () => { document.documentElement.dataset.printRequested = 'true'; }; });
    await page.getByRole('button', { name: 'Print / Save PDF' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-print-requested', 'true');
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('aside')).toBeHidden();
    await expect(page.getByRole('heading', { name: 'My Portfolio' })).toBeVisible();
    expect((await page.pdf()).subarray(0, 5).toString()).toBe('%PDF-');
  } finally {
    expect((await page.request.put(endpoint, { headers, data: { socialLinks: original } })).ok()).toBeTruthy();
  }
});

test('a four-point GPA requires explicit same-scale placement criteria', async ({ page }) => {
  const { users } = loadTestUsers();
  const base = process.env.E2E_API_URL || 'http://localhost:5000/api';
  const student = { Authorization: `Bearer ${users.student.token}` };
  const admin = { Authorization: `Bearer ${users.admin.token}` };
  const endpoint = base + '/profile/me';
  const original = (await (await page.request.get(endpoint, { headers: student })).json()).profile;
  const title = 'QA GPA scale ' + Date.now();
  const eligibility = { minCGPA: 7.5, passingYear: 2026 };
  const deadline = new Date(Date.now() + 7 * 86400000).toISOString();
  try {
    const verifyUrl = base + '/profile/' + original.userId._id + '/academic-verification';
    expect((await page.request.put(endpoint, { headers: student, data: { gpa: 3, gpaScale: 4, graduationYear: 2026 } })).ok()).toBeTruthy();
    expect((await page.request.put(verifyUrl, { headers: admin, data: { values: { gpa: 3, gpaScale: 4, graduationYear: 2026 } } })).ok()).toBeTruthy();
    await loginViaUI(page, 'student');
    await page.goto('/student/profile');
    await expect(page.getByText('GPA (out of 4)', { exact: true }).locator('..')).toContainText('3');
    const offers = [
      ['opportunities', 'opportunity', { driveCode: 'QA-' + Date.now(), company: 'QA', type: 'Internship' }],
      ['scholarships', 'scholarship', { provider: 'QA', amount: 100 }],
    ];
    for (const [collection, key, fields] of offers) {
      const url = base + '/' + collection;
      const created = await page.request.post(url, { headers: admin, data: { ...fields, title, description: title, deadline, eligibility } });
      expect(created.ok()).toBeTruthy();
      const id = (await created.json())[key]._id;
      expect((await page.request.put(url + '/' + id + '/publish', { headers: admin })).ok()).toBeTruthy();
      const matches = await page.request.get(url + '/matching', { headers: student });
      expect(matches.ok()).toBeTruthy();
      expect((await matches.json())[collection].find(item => item._id === id)?.isEligible).toBe(false);
      if (collection === 'opportunities') {
        const edit = await page.request.put(url + '/' + id, { headers: admin, data: { eligibility: { gpaThresholds: [{ scale: 4, minimum: 3 }] } } });
        expect(edit.ok()).toBeTruthy();
        const accepted = await page.request.get(url + '/matching', { headers: student });
        expect((await accepted.json()).opportunities.find(item => item._id === id)?.isEligible).toBe(true);
      }
    }
  } finally {
    const values = { gpa: original.gpa, gpaScale: original.gpaScale, graduationYear: original.graduationYear };
    expect((await page.request.put(endpoint, { headers: student, data: values })).ok()).toBeTruthy();
    const verified = Object.fromEntries(Object.entries(values).filter(([k,v]) => v != null && original.academicVerification?.[k]?.verifiedBy));
    if (Object.keys(verified).length) expect((await page.request.put(base + '/profile/' + original.userId._id + '/academic-verification', { headers: admin, data: { values: verified } })).ok()).toBeTruthy();
  }
});

for (const [role, destination] of [['student', 'Portfolio'], ['faculty', 'Student Tracker'], ['admin', 'Advisor Mappings']]) {
  test(`${role} mobile navigation closes after selection`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUI(page, role);
    await page.getByRole('button', { name: 'Open navigation menu' }).click();
    const link = page.locator('aside nav').getByRole('link', { name: destination });
    const path = await link.getAttribute('href');
    await link.click();
    await expect(page).toHaveURL(url => url.pathname === path);
    await expect.poll(() => page.locator('aside').evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(1);
  });
}
