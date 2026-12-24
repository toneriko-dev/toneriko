/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, test } from '../support/fixtures.js';
import { expectLoadedImage, registerUser, resetState } from '../support/helpers.js';

type DriveFile = { id: string };

function svg(label: string, color: string): Buffer {
	return Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="100%" height="100%" fill="${color}"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="white" font-family="sans-serif" font-size="72">${label}</text></svg>`,
	);
}

async function uploadImage(
	request: APIRequestContext,
	token: string,
	name: string,
	label: string,
	color: string,
): Promise<DriveFile> {
	const response = await request.post('/api/drive/files/create', {
		multipart: {
			i: token,
			force: 'true',
			name,
			file: {
				name,
				mimeType: 'image/svg+xml',
				buffer: svg(label, color),
			},
		},
	});
	expect(response.ok(), await response.text()).toBe(true);
	return (await response.json()) as DriveFile;
}

test('実画像ごとにlightboxを開いて移動・ズーム・閉じる', async ({ page }) => {
	await resetState(page);
	const admin = await registerUser(page, 'admin', 'pass', true);
	const first = await uploadImage(page.request, admin.token, 'lightbox-first.svg', 'FIRST', '#b42318');
	const second = await uploadImage(page.request, admin.token, 'lightbox-second.svg', 'SECOND', '#175cd3');
	const noteResponse = await page.request.post('/api/notes/create', {
		data: { i: admin.token, text: 'Native lightbox browser verification', fileIds: [first.id, second.id] },
	});
	expect(noteResponse.ok(), await noteResponse.text()).toBe(true);
	const note = (await noteResponse.json()) as { createdNote: { id: string } };

	const pageErrors: string[] = [];
	page.on('pageerror', (error) => pageErrors.push(error.message));

	await page.goto(`/notes/${note.createdNote.id}`);
	const firstLink = page.getByRole('link', { name: 'lightbox-first.svg' }).first();
	const secondLink = page.getByRole('link', { name: 'lightbox-second.svg' }).first();
	const firstSource = firstLink.locator('[data-marker]');
	const secondSource = secondLink.locator('[data-marker]');
	await expect(firstLink).toBeVisible();
	await expect(secondLink).toBeVisible();
	await firstLink.click();
	const dialog = page.getByRole('dialog', { name: '画像' });
	await expect(dialog).toBeVisible();
	await expect(dialog.locator('[aria-hidden="false"]')).toContainText('lightbox-first.svg');
	await expect(dialog.locator('[aria-hidden="false"] img[src]').last()).toBeInViewport();
	await expectLoadedImage(dialog.locator('[aria-hidden="false"] img[src]').last());
	await expect(firstSource).toHaveCSS('visibility', 'hidden');
	await dialog.getByRole('button', { name: '次' }).click();
	await expect(dialog.locator('[aria-hidden="false"]')).toContainText('lightbox-second.svg');
	const secondActiveImage = dialog.locator('[aria-hidden="false"] img[src]').last();
	await expect(secondActiveImage).toBeInViewport({ ratio: 0.9 });
	await expectLoadedImage(secondActiveImage);
	await expect(secondSource).toHaveCSS('visibility', 'hidden');
	const activeImage = dialog.locator('[aria-hidden="false"] img[src]').last();
	await activeImage.hover();
	await page.mouse.wheel(0, -600);
	const transformer = dialog.locator('[aria-hidden="false"] div[style*="transform:"]').first();
	await expect(transformer).not.toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');

	await page.keyboard.press('Escape');
	await expect(dialog).toBeHidden();
	await expect(firstSource).not.toHaveCSS('visibility', 'hidden');
	await expect(secondSource).not.toHaveCSS('visibility', 'hidden');

	await secondLink.click();
	await expect(dialog).toBeVisible();
	await expect(dialog.locator('[aria-hidden="false"]')).toContainText('lightbox-second.svg');
	await expect(dialog.locator('[aria-hidden="false"] img[src]').last()).toBeInViewport();
	await page.goBack();
	await expect(dialog).toBeHidden();
	await expect(secondSource).not.toHaveCSS('visibility', 'hidden');
	expect(pageErrors).toEqual([]);
});

type Point = { x: number; y: number };

/** 指の動きをブラウザーの入力として送る。Playwright の touchscreen は 1 本指のタップしかできない。 */
async function createFingers(page: Page) {
	const client = await page.context().newCDPSession(page);
	const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: Point[]) =>
		client.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((point, id) => ({ ...point, id })) });

	return {
		async tap(point: Point) {
			await send('touchStart', [point]);
			await send('touchEnd', []);
		},
		/** 指を from から to へ動かして離す。fingers の要素が指 1 本に当たる。 */
		async drag(fingers: { from: Point; to: Point }[], { hold = 0 } = {}) {
			const steps = 8;
			await send(
				'touchStart',
				fingers.map(({ from }) => from),
			);
			for (let i = 1; i <= steps; i++) {
				await send(
					'touchMove',
					fingers.map(({ from, to }) => ({
						x: from.x + ((to.x - from.x) * i) / steps,
						y: from.y + ((to.y - from.y) * i) / steps,
					})),
				);
			}
			if (hold > 0) await page.waitForTimeout(hold);
			// 指は 1 本ずつ離れる
			if (fingers.length > 1) await send('touchEnd', [fingers[0]!.to]);
			await send('touchEnd', []);
		},
	};
}

const pinch = (center: Point, from: number, to: number) => [
	{ from: { x: center.x - from / 2, y: center.y }, to: { x: center.x - to / 2, y: center.y } },
	{ from: { x: center.x + from / 2, y: center.y }, to: { x: center.x + to / 2, y: center.y } },
];

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
	test.describe(`狭い画面のタッチ操作 (prefers-reduced-motion: ${reducedMotion})`, () => {
		test.use({
			viewport: { width: 360, height: 740 },
			hasTouch: true,
			isMobile: true,
			contextOptions: { reducedMotion },
		});

		// 640x360 の画像は幅いっぱいの 360x202.5 で、画面の中央付近に表示される
		const onImage: Point = { x: 180, y: 370 };
		const outside: Point = { x: 180, y: 640 };
		const besideFileName: Point = { x: 12, y: 20 };

		async function openImage(
			page: Page,
		): Promise<{ dialog: Locator; transformer: Locator; open: () => Promise<void> }> {
			await resetState(page);
			const admin = await registerUser(page, 'admin', 'pass', true);
			const image = await uploadImage(page.request, admin.token, 'a.svg', 'TOUCH', '#175cd3');
			const response = await page.request.post('/api/notes/create', {
				data: { i: admin.token, text: 'Touch verification', fileIds: [image.id] },
			});
			expect(response.ok(), await response.text()).toBe(true);
			const note = (await response.json()) as { createdNote: { id: string } };
			await page.goto(`/notes/${note.createdNote.id}`);

			const dialog = page.getByRole('dialog', { name: '画像' });
			const transformer = dialog.locator('div[style*="transform:"]').first();
			const open = async () => {
				await page.getByRole('link', { name: 'a.svg' }).first().tap();
				await expect(dialog).toBeVisible();
				await expectLoadedImage(dialog.locator('img[src]').last());
				await expect(transformer).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
			};
			await open();
			return { dialog, transformer, open };
		}

		test('画像の外側のタップと、縮めるピンチで閉じる', async ({ page }) => {
			const { dialog, open } = await openImage(page);
			const source = page.getByRole('link', { name: 'a.svg' }).first().locator('[data-marker]');
			const fingers = await createFingers(page);

			await fingers.tap(outside);
			await expect(dialog).toBeHidden();
			await expect(source).not.toHaveCSS('visibility', 'hidden');

			await open();
			await fingers.tap(besideFileName);
			await expect(dialog).toBeHidden();

			await open();
			await fingers.drag(pinch(onImage, 240, 80));
			await expect(dialog).toBeHidden();
			await expect(source).not.toHaveCSS('visibility', 'hidden');
		});

		test('画像の上のタップ、ドラッグ、ダブルタップ、広げるピンチでは閉じない', async ({ page }) => {
			const { dialog, transformer } = await openImage(page);
			const fingers = await createFingers(page);
			// 閉じる操作は、ダブルタップを待つ時間の後に動く
			const expectStillOpen = async () => {
				await page.waitForTimeout(500);
				await expect(dialog).toBeVisible();
			};
			const neutral = 'matrix(1, 0, 0, 1, 0, 0)';

			await fingers.tap(onImage);
			await expectStillOpen();

			// 外側から始めた、閉じるほどではないドラッグ
			await fingers.drag([{ from: outside, to: { x: outside.x, y: outside.y - 40 } }], { hold: 200 });
			await expectStillOpen();
			await expect(transformer).toHaveCSS('transform', neutral);

			// 少しだけ縮めて離すと元に戻る
			await fingers.drag(pinch(onImage, 200, 180));
			await expectStillOpen();
			await expect(transformer).toHaveCSS('transform', neutral);

			// 外側のダブルタップは拡大になり、拡大中の外側のタップは等倍へ戻すだけ
			await fingers.tap(outside);
			await fingers.tap(outside);
			await expectStillOpen();
			await expect(transformer).toHaveCSS('transform', /^matrix\(2, 0, 0, 2,/);
			await fingers.tap({ x: 180, y: 700 });
			await expect(transformer).toHaveCSS('transform', neutral);
			await expectStillOpen();

			// 広げてから縮めたときは、等倍で止まる
			await fingers.drag(pinch(onImage, 80, 240));
			await expect(transformer).not.toHaveCSS('transform', neutral);
			await expectStillOpen();
			await fingers.drag(pinch(onImage, 320, 40));
			await expect(transformer).toHaveCSS('transform', neutral);
			await expectStillOpen();
		});
	});
}
