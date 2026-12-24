/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/** 2 回目のタップをダブルタップと見なす、1 回目からの間隔 (ms) */
export const DOUBLE_TAP_INTERVAL = 300;

export function makeDoubleTapDetector(onDoubletap: (event: TouchEvent) => void) {
	const positionThreshold = 10;

	let lastTapTime = 0;
	let lastTapPosition = { x: 0, y: 0 };

	function onTouchstart(ev: TouchEvent) {
		if (ev.touches.length !== 1) {
			return;
		}
		const touch = ev.touches[0];
		if (touch == null) {
			return;
		}

		const currentTime = Date.now();
		const tapLength = currentTime - lastTapTime;
		const positionDelta = Math.max(
			Math.abs(touch.clientX - lastTapPosition.x),
			Math.abs(touch.clientY - lastTapPosition.y),
		);

		if (tapLength < DOUBLE_TAP_INTERVAL && tapLength > 0 && positionDelta < positionThreshold) {
			onDoubletap(ev);
			lastTapTime = 0;
			return;
		}

		lastTapTime = currentTime;
		lastTapPosition = {
			x: touch.clientX,
			y: touch.clientY,
		};
	}

	function onTouchmove(ev: TouchEvent) {
		if (ev.touches.length === 0) {
			return;
		}
		const touch = ev.touches[0];
		if (touch == null) {
			return;
		}
		const positionDelta = Math.max(
			Math.abs(touch.clientX - lastTapPosition.x),
			Math.abs(touch.clientY - lastTapPosition.y),
		);
		if (positionDelta > positionThreshold) {
			lastTapTime = 0;
		}
	}

	function reset() {
		lastTapTime = 0;
		lastTapPosition = { x: 0, y: 0 };
	}

	return { onTouchstart, onTouchmove, reset };
}
