-- 利用者の絵文字は i/update と同じく、初出順に重複を除いて 128 件 (MAX_USER_EMOJIS) までに絞る。
UPDATE "user" SET "emojis" = ARRAY(
	SELECT "name" FROM (
		SELECT "name", min("position") AS "position" FROM unnest("user"."emojis") WITH ORDINALITY AS "t"("name", "position") GROUP BY "name"
	) AS "names" ORDER BY "position" LIMIT 128
) WHERE cardinality("emojis") > 128;
