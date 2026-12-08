-- A branch price override of 0 is legal.
--
-- The old CHECK refused `price > 0`, which made it impossible to price a
-- service at zero for one outlet: a complimentary line, or an item bundled
-- into a package. The catalogue rule is now `price >= 0` (a NEGATIVE price is
-- still refused), and this constraint has to agree with it — otherwise the API
-- accepts a 0 override and the database rejects it with a 3819 error.
--
-- Hand-written on purpose: this project does not run `prisma migrate dev`.
-- The column type is unchanged (DECIMAL(12,2)), so no data migration is
-- needed: every existing row already satisfies `price >= 0`.

ALTER TABLE `branch_service_prices`
  DROP CHECK `branch_service_prices_price_positive`;

ALTER TABLE `branch_service_prices`
  ADD CONSTRAINT `branch_service_prices_price_non_negative` CHECK (`price` >= 0);
