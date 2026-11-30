import { test, expect } from '@playwright/test';
import { loginViaUI } from '../helpers/auth.js';

test.describe('V14 Stabilization UI Flows', () => {
  test('AI Coach preserves prompt history on error, avoids bogus bot bubbles, and retries without duplicating prompt', async ({ page }) => {
    await loginViaUI(page, 'student');

    let attempt = 0;
    await page.route('**/api/ai/chat', async (route) => {
      attempt += 1;
      if (attempt === 1) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            success: false,
            code: 'AI_SERVICE_UNAVAILABLE',
            message: 'AI Coach is temporarily unavailable. Your conversation history was preserved — please retry.',
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          response: 'Deloitte HCE preparation plan ready.',
          conversationId: '507f1f77bcf86cd7994390aa',
          messageCount: 2,
          modelUsed: 'gemini-3.5-flash-lite',
        }),
      });
    });

    await page.goto('/student/ai-chat');
    const promptText = 'Explain Deloitte HCE role skills and rounds';
    await page.getByPlaceholder('Ask your AI coach anything...').fill(promptText);
    await page.locator('form button[type="submit"]').click();

    await expect(page.getByRole('alert')).toContainText('temporarily unavailable');
    await expect(page.getByRole('button', { name: 'Retry prompt' })).toBeVisible();
    await expect(page.getByText(promptText)).toHaveCount(1);
    await expect(page.getByText('Sorry, I could not complete that request')).toHaveCount(0);

    await page.getByRole('button', { name: 'Retry prompt' }).click();
    await expect(page.getByText('Deloitte HCE preparation plan ready.')).toBeVisible();
    await expect(page.getByText(promptText)).toHaveCount(1);
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('Student sees verified academic scale/status on Profile and Placement Checklist', async ({ page }) => {
    await loginViaUI(page, 'student');
    await page.goto('/student/profile');
    await expect(page.getByText('Verified').first()).toBeVisible();

    await page.goto('/student/placements');
    await expect(page.getByText('Eligibility Checklist')).toBeVisible();
    await expect(page.getByText('8.50 / 10')).toBeVisible();
    await expect(page.getByText('All Fields Verified')).toBeVisible();
  });

  test('Admin can open universal Academic & Document Review on Advisor Mappings and view Needs Revision analytics', async ({ page }) => {
    await loginViaUI(page, 'admin');
    await page.goto('/admin/advisors');
    await page.getByRole('button', { name: 'Verify & Docs' }).first().click();
    await expect(page.getByRole('heading', { name: /Student Record Review/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Academic verification' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Student documents' })).toBeVisible();
    await page.getByRole('button', { name: 'Close Review' }).click();

    await page.goto('/admin/analytics');
    await expect(page.getByText('Needs Revision')).toBeVisible();
    await expect(page.getByText('Non-archived Total:')).toBeVisible();
  });
});
