-- 20261206220000_user_username
--
-- LOGIN IDENTITY: email -> username.
--
-- A laundry owner provisions a cashier at the counter; asking for an email
-- address there is friction with no payoff (the cashier never receives mail from
-- this app). `username` becomes the login identity and `email` becomes OPTIONAL,
-- so the two ways of identifying a person stop competing for the same column.
--
-- HAND-WRITTEN because laundry_db is UNMANAGED: no `prisma migrate dev`, no
-- `prisma db push`. Applied by scripts/migrations/apply-20261206220000-user-username.sh,
-- which refuses to re-run and asserts zero duplicate usernames afterwards.

-- ── A. The new identity column ──────────────────────────────────────────────
-- NULL-able on purpose: the backfill below needs a writable window, and a legacy
-- row must never be blocked by an application-level format rule.
ALTER TABLE `users`
  ADD COLUMN `username` VARCHAR(64) NULL AFTER `name`;

-- ── B. Backfill from the email local-part ───────────────────────────────────
-- 'some.one@example.com' -> 'some.one'. Everything outside
-- [A-Za-z0-9._-] becomes a dot, then leading/trailing dots are trimmed so the
-- result is already close to what the API accepts.
UPDATE `users`
SET `username` = NULLIF(
  TRIM(BOTH '.' FROM LOWER(REGEXP_REPLACE(SUBSTRING_INDEX(`email`, '@', 1), '[^A-Za-z0-9._-]', '.'))),
  ''
)
WHERE `username` IS NULL;

-- A local-part that reduced to nothing (e.g. an address starting with '@')
-- still needs a stable identity rather than NULL.
UPDATE `users` SET `username` = CONCAT('user', `id`) WHERE `username` IS NULL;

-- ── C. Deterministic de-duplication ─────────────────────────────────────────
-- Two staff members can share a local-part across domains (rina@a / rina@b).
-- Every collision AFTER the first gets its own id appended, so the UNIQUE index
-- in step D cannot fail on a live database. The derived table is materialised,
-- which is what makes reading and writing `users` in one statement legal here.
UPDATE `users` u
JOIN (
  SELECT `id`, `username`,
         ROW_NUMBER() OVER (PARTITION BY `username` ORDER BY `id`) AS rn
  FROM `users`
) d ON d.`id` = u.`id` AND d.`rn` > 1
SET u.`username` = CONCAT(LEFT(u.`username`, 50), '.', u.`id`);

-- ── D. Uniqueness, then relax email ─────────────────────────────────────────
-- MySQL allows many NULLs inside a UNIQUE index, so an email-less account is
-- legal from here on. Existing addresses are untouched.
ALTER TABLE `users` ADD UNIQUE KEY `users_username_key` (`username`);
ALTER TABLE `users` MODIFY `email` VARCHAR(190) NULL;
