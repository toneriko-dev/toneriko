/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, test } from '../support/fixtures.js';
import { closeInitialUserSetup, login, registerUser, resetState } from '../support/helpers.js';

// 列の幅で形が変わる境: 1264px 以上は右の列あり、752px 未満は中央の列だけ (1rem = 16px のとき)
const WIDE = { width: 1440, height: 900 };
// 960px 以上 1264px 未満: 左のメニューと中央の列。右の列は出ない
const MIDDLE = { width: 1024, height: 768 };
const PHONE = { width: 390, height: 844 };

test.describe('画面の列', () => {
	test.beforeEach(async ({ page }) => {
		await resetState(page);
		await registerUser(page, 'alice', 'alice1234', true);
		await login(page, 'alice', 'alice1234');
		await closeInitialUserSetup(page);
	});

	/** 本文の列の左端と幅 */
	const textColumn = (page: import('@playwright/test').Page) =>
		page
			.locator('._columnText')
			.first()
			.evaluate((el) => {
				const box = el.getBoundingClientRect();
				const { paddingLeft, paddingRight } = getComputedStyle(el);
				return {
					left: box.left + parseFloat(paddingLeft),
					width: box.width - parseFloat(paddingLeft) - parseFloat(paddingRight),
				};
			});

	/** 出ているウィジェットに投稿フォームを加える */
	const addPostForm = async (page: import('@playwright/test').Page) => {
		await page.locator('[data-cy-widget-edit]').click();
		await page.locator('[data-cy-widget-select]').getByRole('button').click();
		await page.getByRole('menuitem', { name: '投稿フォーム' }).click();
		await page.locator('[data-cy-widget-add]').click();
		await page.getByRole('button', { name: '編集を終了' }).click();
	};

	test('種類の違う画面でも、本文の左端と幅が変わらない', async ({ page }) => {
		await page.setViewportSize(WIDE);
		await page.goto('/about');
		await expect(page.locator('._columnText').first()).toBeVisible();
		const expected = await textColumn(page);
		expect(expected.width).toBe(560);

		for (const path of ['/settings/privacy', '/admin/settings', '/announcements', '/my/lists']) {
			await page.goto(path);
			await expect(page.locator('._columnText').first()).toBeVisible();
			expect(await textColumn(page), path).toEqual(expected);
		}
	});

	test('広い画面では、設定の一覧が中身の右に並び、キーボードでは中身より先に届く', async ({ page }) => {
		await page.setViewportSize(WIDE);
		await page.goto('/settings/privacy');
		const list = page.getByRole('navigation', { name: '設定' });
		await expect(list).toBeVisible();
		const content = await textColumn(page);
		expect((await list.boundingBox())?.x).toBeGreaterThanOrEqual(content.left + content.width);

		await list.getByRole('link', { name: 'その他' }).focus();
		await page.keyboard.press('Shift+Tab');
		await expect(list.getByRole('link', { name: 'アカウントのデータ' })).toBeFocused();
		const listComesFirst = await list.evaluate((el) => {
			const main = document.querySelector('.vvcocwet .main');
			return main != null && (el.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
		});
		expect(listComesFirst).toBe(true);

		await list.getByRole('link', { name: 'プロフィール' }).press('Enter');
		await expect(page).toHaveURL(/\/settings\/profile$/);
		const main = page.locator('.vvcocwet .main');
		await expect(main.getByText('自己紹介', { exact: true })).toBeVisible();
		await page.goBack();
		await expect(page).toHaveURL(/\/settings\/privacy$/);
		await expect(list).toBeVisible();
		await expect(main.getByText('フォローを承認制にする', { exact: true })).toBeVisible();
		await expect(main.getByText('自己紹介', { exact: true })).toBeHidden();
	});

	test('狭い画面では、設定の一覧から中身へ進み、一覧へ戻れる', async ({ page }) => {
		await page.setViewportSize(PHONE);
		await page.goto('/settings');
		const list = page.getByRole('navigation', { name: '設定' });
		await list.getByRole('link', { name: 'プライバシー' }).click();
		await expect(page).toHaveURL(/\/settings\/privacy$/);
		await expect(list).toBeHidden();
		await expect(page.locator('.vvcocwet .main').getByText('フォローを承認制にする', { exact: true })).toBeVisible();
		await page.goBack();
		await expect(page).toHaveURL(/\/settings$/);
		await expect(list).toBeVisible();

		await page.goto('/settings/privacy');
		await expect(list).toBeHidden();
		await page.locator('.vvcocwet').getByRole('link', { name: '設定', exact: true }).click();
		await expect(page).toHaveURL(/\/settings$/);
		await expect(list).toBeVisible();
	});

	test('入力の途中で画面の幅が変わっても、書いた内容が残る', async ({ page }) => {
		await page.setViewportSize(WIDE);
		await page.goto('/settings/profile');
		const list = page.getByRole('navigation', { name: '設定' });
		const bio = page.locator('.vvcocwet .main textarea').first();
		await bio.fill('まだ保存していない自己紹介');
		await page.setViewportSize(PHONE);
		await expect(list).toBeHidden();
		await expect(bio).toHaveValue('まだ保存していない自己紹介');
		await page.setViewportSize(WIDE);
		await expect(list).toBeVisible();
		await expect(bio).toHaveValue('まだ保存していない自己紹介');
	});

	test('設定の一覧を開いたまま画面が広くなると、初めの項目の中身を右の一覧と並べる', async ({ page }) => {
		await page.setViewportSize(MIDDLE);
		await page.goto('/settings');
		const list = page.getByRole('navigation', { name: '設定' });
		await expect(list).toBeVisible();
		await page.setViewportSize(WIDE);
		await expect(page).toHaveURL(/\/settings\/profile$/);
		await expect(page.locator('.vvcocwet .main').getByText('自己紹介', { exact: true })).toBeVisible();
		await expect(list).toBeVisible();
	});

	test('一覧を出さない管理の画面から一覧へ戻ったあと画面が広くなっても、一覧と中身を出す', async ({ page }) => {
		await page.setViewportSize(MIDDLE);
		await page.goto('/admin/emojis');
		const list = page.getByRole('navigation', { name: 'コントロールパネル' });
		await expect(list).toBeHidden();
		await page.locator('.hiyeyicy').getByRole('link', { name: 'コントロールパネル', exact: true }).click();
		await expect(page).toHaveURL(/\/admin$/);
		await expect(list).toBeVisible();

		await page.setViewportSize(WIDE);
		await expect(list).toBeVisible();
		await expect(page).toHaveURL(/\/admin\/overview$/);
		await expect(page.locator('.hiyeyicy .main').getByText('アクティブユーザー数').first()).toBeVisible();

		// 広い画面では、一覧を出さない画面も、一覧から開いて一覧へ戻れる。
		await list.getByRole('link', { name: 'カスタム絵文字' }).click();
		await expect(page).toHaveURL(/\/admin\/emojis$/);
		await expect(list).toBeHidden();
		await page.locator('.hiyeyicy').getByRole('link', { name: 'コントロールパネル', exact: true }).click();
		await expect(page).toHaveURL(/\/admin\/overview$/);
		await expect(list).toBeVisible();
	});

	test('ウィジェットを開いたまま画面の幅が変わっても、投稿の欄は 1 つで、書いた内容が残る', async ({ page }) => {
		await page.setViewportSize(MIDDLE);
		await page.goto('/about');
		const openWidgets = page.getByRole('button', { name: 'ウィジェット', exact: true });
		await openWidgets.click();
		await addPostForm(page);

		const form = page.locator('[data-cy-post-form-text]');
		await expect(form).toHaveCount(1);
		await form.fill('A');
		await form.evaluate((el) => {
			(el as HTMLElement & { opened?: boolean }).opened = true;
		});
		await page.setViewportSize(WIDE);
		await expect(form).toHaveCount(1);
		await expect(form).toHaveValue('A');
		// 作り直さずに同じ欄を移す。変換の途中の文字や、開いてある選択も失わない。
		expect(await form.evaluate((el) => (el as HTMLElement & { opened?: boolean }).opened)).toBe(true);
		const content = await textColumn(page);
		expect((await form.boundingBox())?.x).toBeGreaterThanOrEqual(content.left + content.width);

		await form.fill('AB');
		await page.setViewportSize(MIDDLE);
		await expect(form).toBeHidden();
		await openWidgets.click();
		await expect(form).toBeVisible();
		await expect(form).toHaveCount(1);
		await expect(form).toHaveValue('AB');
	});

	test('下書きを復元しない設定でも、右の列が隠れて戻ったとき、投稿の欄に書いた内容が残る', async ({ page }) => {
		await page.setViewportSize(WIDE);
		await page.goto('/settings/preferences');
		const main = page.locator('.vvcocwet .main');
		await main.getByText('タイムラインとノート', { exact: true }).click();
		await main.getByText('常に復元する', { exact: true }).click();
		await page.getByRole('menuitem', { name: '復元しない' }).click();
		await expect(main.getByText('復元しない', { exact: true })).toBeVisible();

		await page.goto('/about');
		await addPostForm(page);
		const form = page.locator('[data-cy-post-form-text]');
		await form.fill('書きかけ');
		const expectKept = async () => {
			await expect(form).toBeVisible();
			await expect(form).toHaveCount(1);
			await expect(form).toHaveValue('書きかけ');
		};

		await page.setViewportSize({ width: 1200, height: 900 });
		await expect(form).toBeHidden();
		await page.setViewportSize(WIDE);
		await expectKept();

		for (const name of ['設定', 'コントロールパネル']) {
			await page.getByRole('link', { name, exact: true }).click();
			await expect(page.getByRole('navigation', { name })).toBeVisible();
			await expect(form).toBeHidden();
			await page.goBack();
			await expect(page).toHaveURL(/\/about$/);
			await expectKept();
		}
	});

	test('アイコンだけのメニューでも、リンクを名前で選べる', async ({ page }) => {
		await page.setViewportSize({ width: 900, height: 800 });
		await page.goto('/about');
		for (const name of ['タイムライン', '通知', '設定']) {
			await expect(page.getByRole('link', { name, exact: true }), name).toBeVisible();
		}
	});
});
