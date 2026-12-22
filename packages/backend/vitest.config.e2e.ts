import { defineConfig, mergeConfig } from 'vitest/config';
import { BaseSequencer } from 'vitest/node';
import type { TestSpecification } from 'vitest/node';
import { baseConfig } from './vitest.config.js';

// vitest のデフォルトはdurationキャッシュ順でファイル実行順が毎回変わる。共有DBを使うe2eは
// 順序依存の失敗が「run毎に別の場所」に出て追えなくなるため、常にパス順で固定する。
// bun ランタイムでは多数のファイル引数を渡すと vitest が起動後にハングするため、
// include glob と sequencer を使う。
class AlphabeticalSequencer extends BaseSequencer {
	override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
		return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId));
	}
}

export default mergeConfig(
	baseConfig,
	defineConfig({
		test: {
			fileParallelism: false,
			// 起動するサーバーはビルド済みなので、vitest に変換させず Bun でそのまま読む。変換させると、サーバーの中で
			// Error の stack を読んだときに、vitest 5.0 の位置の変換が例外を投げてサーバーごと止まる。
			server: { deps: { external: [/\/built-test\//] } },
			include: ['./test/e2e/**/*.test.ts'],
			globalSetup: './test/target.ts',
			setupFiles: ['./test/setup.e2e.ts'],
			sequence: {
				sequencer: AlphabeticalSequencer,
			},
		},
	}),
);
