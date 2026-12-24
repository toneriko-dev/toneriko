-- 設定用の秘密鍵は、2 要素認証の設定を終えるまでの間だけ持つ。設定が済んだ利用者の値と、終えないまま残った値を消す。
UPDATE "user_profile" SET "twoFactorTempSecret" = NULL WHERE "twoFactorTempSecret" IS NOT NULL;
