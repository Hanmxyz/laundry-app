-- 20261203100000_customer_is_member
--
-- WAVE 11: MEMBER vs CUSTOMER
--
-- A registered customer and a loyalty punch-card MEMBER are no longer the
-- same thing. `customers.is_member` splits the two: only a member accrues
-- qualified free slots (the loyaltyCounters predicate filters on
-- `customer.isMember = true`), while a plain registered customer is just a
-- contact the shop can pick on the nota form.
--
-- The backfill marks EVERY existing row a member: under the pre-wave
-- semantics every registered customer accrued loyalty, so flipping them to
-- non-members would silently take away slots that were already being
-- punched. New rows default to 0 (plain customer) and are promoted either
-- through the customer form or the `becomeMember` checkbox on order create.

ALTER TABLE customers ADD COLUMN is_member TINYINT(1) NOT NULL DEFAULT 0 AFTER status;

-- Every pre-wave registered customer accrued loyalty; keep it that way.
UPDATE customers SET is_member = 1;
