/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/** 配送のジョブを、今も自分が受け持っているか。 */
export type DeliveryRight = {
	/** ジョブのロックを失うと中断される。 */
	signal: AbortSignal;
	/**
	 * リクエストを送る直前に呼ぶ。送る必要がなくなっていれば理由を返し、受け持ちを失っていれば DeliveryRightLostError を投げる。
	 * null を返した後、ロックの期限までは、新しい配送が追い越さない。
	 */
	confirm: () => Promise<string | null>;
};

/** 受け持ちを失った配送。結果はほかの worker が決めるので、失敗として記録しない。 */
export class DeliveryRightLostError extends Error {
	constructor(options?: ErrorOptions) {
		super('The delivery is no longer owned by this worker', options);
		this.name = 'DeliveryRightLostError';
	}
}
