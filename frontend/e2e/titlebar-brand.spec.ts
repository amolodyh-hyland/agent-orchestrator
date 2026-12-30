import { expect, test, type Locator, type Page } from "@playwright/test";
import { installFakeAgent } from "./support/fake-bridge";

// Regression guard for #366 (macOS): the sidebar's "Orchestrator" brand
// must never sit under the titlebar's sidebar toggle or history arrows, and the
// wordmark must stay readable. The brand shares the TitlebarNav row with those
// buttons, so these tests lock that the boxes never overlap and the wordmark
// is not clipped.
//
// macOS-only: TitlebarNav (and the bug) gate on navigator.userAgent looking like
// a Mac, read once at module load. Force a Mac UA so this is deterministic
// regardless of the host/CI OS.
test.use({
	userAgent:
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
});

test.beforeEach(async ({ page }) => {
	await installFakeAgent(page, { platform: "MacIntel", workers: [{ id: "brand-worker", title: "Brand worker", mode: "tui" }] });
});

const nav = (page: Page) => page.locator('[data-slot="titlebar-nav"]');
const brand = (page: Page) => nav(page).locator("[data-brand-label]");

// Two boxes overlap iff they intersect on both axes.
function overlaps(a: { x: number; y: number; width: number; height: number }, b: typeof a) {
	return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

// The brand <span> has `truncate` (overflow:hidden), so it stays "visible" even
// when clipped to nothing. Compare scroll vs client width to prove the wordmark
// is actually fully rendered, not just present-but-clipped.
async function isTruncated(span: Locator) {
	return span.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
}

async function expectBrandClearsCluster(page: Page) {
	const span = brand(page);
	await expect(span).toHaveText("Orchestrator");
	await expect(span).toBeVisible();
	const brandBox = await span.boundingBox();
	expect(brandBox).not.toBeNull();

	const buttons = nav(page).getByRole("button", { name: /^(Collapse sidebar|Go back|Go forward)$/ });
	await expect(buttons).toHaveCount(3);
	for (const button of await buttons.all()) {
		const box = await button.boundingBox();
		expect(box).not.toBeNull();
		expect(overlaps(brandBox!, box!), await button.getAttribute("aria-label") ?? "").toBe(false);
	}
	expect(await isTruncated(span)).toBe(false);
}

test("home board route: brand clears the macOS titlebar cluster and stays readable", async ({ page }) => {
	await page.goto("/#/");
	await expectBrandClearsCluster(page);
});

test("project board route: brand clears the macOS titlebar cluster and stays readable", async ({ page }) => {
	await page.goto("/#/");
	// In-app nav to /projects/:id (a hard load boots the router at the board).
	await page.getByRole("button", { name: /^fake-proj / }).click();
	await expect(page).toHaveURL(/#\/projects\/fake-proj$/);

	await expectBrandClearsCluster(page);
});

test("brand stays put and readable when navigating board → session", async ({ page }) => {
	await page.goto("/#/");
	await page.getByRole("button", { name: /^fake-proj / }).click();
	await expect(page).toHaveURL(/#\/projects\/fake-proj$/);
	await expect(brand(page)).toBeVisible();

	const boardBrandBox = await brand(page).boundingBox();
	expect(boardBrandBox).not.toBeNull();

	await page.locator('[data-testid="board-session-card"][data-session-id="brand-worker"]').click();
	await expect(page).toHaveURL(/#\/projects\/fake-proj\/sessions\/brand-worker$/);
	await expect(page.getByRole("tab").first()).toBeVisible();

	const sessionBrandBox = await brand(page).boundingBox();
	expect(sessionBrandBox).not.toBeNull();
	// Persistent shell element: no vertical/horizontal jump across the transition.
	expect(Math.abs(sessionBrandBox!.x - boardBrandBox!.x)).toBeLessThanOrEqual(1);
	expect(Math.abs(sessionBrandBox!.y - boardBrandBox!.y)).toBeLessThanOrEqual(1);
	await expectBrandClearsCluster(page);
});
