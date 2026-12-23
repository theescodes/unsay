import { chat, expect, test } from './fixtures';

interface Chrome {
	tabs: { query(query: { active: boolean }): Promise<unknown[]> };
	action: { onClicked: { dispatch(tab: unknown): void } };
}

test('a toolbar click outside claude.ai leaves that tab alone and opens the panel in a new one', async ({
	claude,
	context,
	page
}) => {
	await claude.open({ chats: [chat(1, 40)] });
	await page.goto('about:blank');

	const opened = context.waitForEvent('page');
	await context.serviceWorkers()[0]!.evaluate(async () => {
		// Playwright can't click the toolbar; this fires the event such a click does.
		const { tabs, action } = (globalThis as unknown as { chrome: Chrome }).chrome;
		const [tab] = await tabs.query({ active: true });
		action.onClicked.dispatch(tab);
	});

	const tab = await opened;
	await expect(tab.getByRole('dialog')).toBeVisible();
	expect(tab.url()).toBe('https://claude.ai/recents');
	expect(page.url()).toBe('about:blank');
});
