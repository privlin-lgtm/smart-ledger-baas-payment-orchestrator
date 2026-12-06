-- Code-health review 2026-12-06, findings 1 and 2.
--
-- 1. Settlement used to post the ledger transaction from application code and only then
--    flip the record's status with a conditional UPDATE. Competing outcomes (capture vs
--    reverse, settle vs fail) used different idempotency keys, so two concurrent calls
--    could both read the open status and both post. settle_payout() and
--    settle_card_authorization() below lock the record row (SELECT ... FOR UPDATE), check
--    its status, post and update it in one database transaction, so the second caller
--    waits, sees the terminal status and posts nothing.
--
-- 2. post_transaction / post_guarded_debit returned whatever transaction already held a
--    key, without checking it was the same posting. A caller-chosen key could collide with
--    a derived '<key>:hold' key and make a payout or card hold skip its balance check. A
--    replayed key now only returns the original transaction if its ledger entries are
--    identical; anything else raises idempotency_key_conflict. Derived keys now start with
--    their operation ('payout:', 'card-auth:'), a namespace the API refuses for caller keys.
--
-- Records opened before this migration used the old derived keys ('<key>:hold',
-- '<key>:settle', ...). The functions below look for those too, so a retry or late webhook
-- for an old record reuses what was already posted instead of posting it again.
--
-- Also closes two same-key races: post_transaction no longer fails with a raw unique
-- violation when two identical requests arrive together, and post_guarded_debit re-checks
-- the key after taking its account lock instead of before.

-- True when an existing transaction's entries are exactly p_entries (same accounts, amounts
-- and currencies, any order).
create or replace function public.transaction_entries_match(p_transaction_id uuid, p_entries jsonb)
returns boolean
language sql
stable
set search_path = ''
as $$
  with existing as (
    select account_id, amount_cents, currency from public.ledger_entries where transaction_id = p_transaction_id
  ), requested as (
    select (e->>'account_id')::uuid, (e->>'amount_cents')::bigint, coalesce(e->>'currency', 'USD')
    from jsonb_array_elements(p_entries) e
  )
  select not exists (select * from existing except all select * from requested)
     and not exists (select * from requested except all select * from existing);
$$;

-- Every key the database derives for a record's settlement: '<operation>:<caller key>:<step>'.
-- api/src/lib/idempotency.ts mirrors this for the hold step; keep the two in step.
create or replace function public.derived_idempotency_key(p_operation text, p_caller_key text, p_step text)
returns text
language sql
immutable
set search_path = ''
as $$
  select p_operation || ':' || p_caller_key || ':' || p_step;
$$;

create or replace function public.post_transaction(
  p_idempotency_key text,
  p_description text,
  p_entries jsonb,
  p_reversal_of uuid default null
) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_transaction_id uuid;
  v_sum bigint;
begin
  if jsonb_array_length(p_entries) < 2 then
    raise exception 'a transaction requires at least two ledger entries';
  end if;

  select coalesce(sum((entry->>'amount_cents')::bigint), 0)
  into v_sum
  from jsonb_array_elements(p_entries) as entry;

  if v_sum <> 0 then
    raise exception 'ledger entries must sum to zero, got %', v_sum;
  end if;

  -- on conflict: a concurrent identical request that inserted the key first makes this a
  -- replay (checked below) rather than a unique-violation error.
  insert into public.transactions (idempotency_key, description, reversal_of)
  values (p_idempotency_key, p_description, p_reversal_of)
  on conflict (idempotency_key) do nothing
  returning id into v_transaction_id;

  if v_transaction_id is null then
    select id into v_transaction_id from public.transactions where idempotency_key = p_idempotency_key;
    if not public.transaction_entries_match(v_transaction_id, p_entries) then
      raise exception 'idempotency_key_conflict: key % was already used for a different transaction', p_idempotency_key;
    end if;
    return v_transaction_id;
  end if;

  insert into public.ledger_entries (transaction_id, account_id, amount_cents, currency)
  select
    v_transaction_id,
    (entry->>'account_id')::uuid,
    (entry->>'amount_cents')::bigint,
    coalesce(entry->>'currency', 'USD')
  from jsonb_array_elements(p_entries) as entry;

  return v_transaction_id;
end;
$$;

-- p_legacy_key: the key an older API version used for the same hold. If a hold with exactly
-- these entries was already posted under it, that hold is returned instead of a second one.
drop function if exists public.post_guarded_debit(text, text, uuid, uuid, bigint);

create or replace function public.post_guarded_debit(
  p_idempotency_key text,
  p_description text,
  p_debit_account_id uuid,
  p_credit_account_id uuid,
  p_amount_cents bigint,
  p_legacy_key text default null
) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_balance bigint;
  v_entries jsonb;
  v_existing_id uuid;
begin
  v_entries := jsonb_build_array(
    jsonb_build_object('account_id', p_debit_account_id, 'amount_cents', -p_amount_cents),
    jsonb_build_object('account_id', p_credit_account_id, 'amount_cents', p_amount_cents)
  );

  -- Lock first, then look for the key: a concurrent identical request that got here first
  -- has committed its hold by the time this lock is granted, so it is seen as a replay
  -- instead of being balance-checked a second time.
  select balance_cents into v_balance from public.accounts where id = p_debit_account_id for update;
  if v_balance is null then
    raise exception 'account % not found', p_debit_account_id;
  end if;

  if p_legacy_key is not null then
    select id into v_existing_id from public.transactions where idempotency_key = p_legacy_key;
    if v_existing_id is not null and public.transaction_entries_match(v_existing_id, v_entries) then
      return v_existing_id;
    end if;
  end if;

  -- Only a new key needs the balance check. A replay of this exact hold returns the original
  -- id from post_transaction, which raises idempotency_key_conflict if the key was used for
  -- anything else, so a colliding key can't skip the check.
  if not exists (select 1 from public.transactions where idempotency_key = p_idempotency_key)
     and v_balance < p_amount_cents then
    raise exception 'insufficient_funds: balance % is less than requested %', v_balance, p_amount_cents;
  end if;

  return public.post_transaction(p_idempotency_key, p_description, v_entries);
end;
$$;

create or replace function public.system_account_id(p_name text)
returns uuid
language plpgsql
stable
set search_path = ''
as $$
declare
  v_id uuid;
begin
  select id into v_id from public.accounts where type = 'system' and name = p_name;
  if v_id is null then
    raise exception 'system account % is missing', p_name;
  end if;
  return v_id;
end;
$$;

-- An older API version posted settlements under '<caller key>:<step>' and only then updated the
-- record, so a record can still be open with its settlement already posted. Returns the first
-- of p_steps that has such a transaction, recognised by its debit of the whole held amount
-- from the hold account (so an unrelated transaction that reused the key isn't adopted).
create or replace function public.legacy_settlement(
  p_caller_key text,
  p_steps text[],
  p_hold_account_id uuid,
  p_amount_cents bigint
) returns table (transaction_id uuid, step text)
language sql
stable
set search_path = ''
as $$
  select t.id, s.step
  from unnest(p_steps) with ordinality as s(step, ord)
  join public.transactions t on t.idempotency_key = p_caller_key || ':' || s.step
  where exists (
    select 1 from public.ledger_entries le
    where le.transaction_id = t.id and le.account_id = p_hold_account_id and le.amount_cents = -p_amount_cents
  )
  order by s.ord
  limit 1;
$$;

-- Settle or fail a processing payout. Returns the payout row (no row if the id is unknown).
-- A payout already out of 'processing' is returned unchanged and nothing is posted.
-- Settled moves the held funds Payouts Clearing -> External Bank Rail; failed returns them to
-- the payout's account.
create or replace function public.settle_payout(
  p_payout_id uuid,
  p_outcome text,
  p_failure_reason text default null
) returns setof public.payouts
language plpgsql
set search_path = ''
as $$
declare
  v_payout public.payouts;
  v_settled boolean := p_outcome = 'settled';
  v_clearing uuid;
  v_transaction_id uuid;
  v_legacy_step text;
begin
  if p_outcome is null or p_outcome not in ('settled', 'failed') then
    raise exception 'invalid payout outcome %', p_outcome;
  end if;

  select * into v_payout from public.payouts where id = p_payout_id for update;
  if not found then
    return;
  end if;
  if v_payout.status <> 'processing' then
    return next v_payout;
    return;
  end if;

  v_clearing := public.system_account_id('Payouts Clearing');

  -- Money already moved under an old-format key decides the outcome, whatever was asked.
  select l.transaction_id, l.step into v_transaction_id, v_legacy_step
  from public.legacy_settlement(
    v_payout.idempotency_key,
    case when v_settled then array['settle', 'fail'] else array['fail', 'settle'] end,
    v_clearing,
    v_payout.amount_cents
  ) l;
  if v_legacy_step is not null then
    v_settled := v_legacy_step = 'settle';
  else
    v_transaction_id := public.post_transaction(
      public.derived_idempotency_key('payout', v_payout.idempotency_key, case when v_settled then 'settle' else 'fail' end),
      case when v_settled
        then 'Payout ' || v_payout.id || ' settled via simulated bank rail'
        else 'Payout ' || v_payout.id || ' failed: ' || coalesce(p_failure_reason, 'unknown')
      end,
      jsonb_build_array(
        jsonb_build_object('account_id', v_clearing, 'amount_cents', -v_payout.amount_cents),
        jsonb_build_object(
          'account_id', case when v_settled then public.system_account_id('External Bank Rail') else v_payout.account_id end,
          'amount_cents', v_payout.amount_cents)
      )
    );
  end if;

  update public.payouts
  set status = case when v_settled then 'settled' else 'failed' end,
      settlement_transaction_id = v_transaction_id,
      external_reference = case when v_settled then 'sim_' || gen_random_uuid() end,
      settled_at = case when v_settled then now() end,
      failure_reason = case when not v_settled then coalesce(p_failure_reason, 'unknown') end,
      failed_at = case when not v_settled then now() end
  where id = p_payout_id
  returning * into v_payout;

  return next v_payout;
end;
$$;

-- Capture (optionally partially) or reverse an authorized card authorization. Returns the
-- row (no row if the id is unknown). One no longer 'authorized' is returned unchanged.
-- Both empty the hold: the captured part goes to Card Network Settlement, the rest back to
-- the account (a reverse is a capture of nothing).
create or replace function public.settle_card_authorization(
  p_authorization_id uuid,
  p_action text,
  p_capture_amount_cents bigint default null
) returns setof public.card_authorizations
language plpgsql
set search_path = ''
as $$
declare
  v_auth public.card_authorizations;
  v_action text := p_action;
  v_holds uuid;
  v_capture bigint;
  v_entries jsonb;
  v_transaction_id uuid;
  v_legacy_step text;
begin
  if p_action is null or p_action not in ('capture', 'reverse') then
    raise exception 'invalid authorization action %', p_action;
  end if;

  select * into v_auth from public.card_authorizations where id = p_authorization_id for update;
  if not found then
    return;
  end if;
  if v_auth.status <> 'authorized' then
    return next v_auth;
    return;
  end if;

  v_holds := public.system_account_id('Card Holds');

  -- Money already moved under an old-format key decides the outcome, whatever was asked.
  select l.transaction_id, l.step into v_transaction_id, v_legacy_step
  from public.legacy_settlement(
    v_auth.idempotency_key,
    case when p_action = 'capture' then array['capture', 'reverse'] else array['reverse', 'capture'] end,
    v_holds,
    v_auth.amount_cents
  ) l;

  if v_legacy_step is not null then
    v_action := v_legacy_step;
    select coalesce(sum(le.amount_cents), 0) into v_capture
    from public.ledger_entries le
    where le.transaction_id = v_transaction_id
      and le.account_id = public.system_account_id('Card Network Settlement');
  else
    if p_action = 'capture' then
      v_capture := coalesce(p_capture_amount_cents, v_auth.amount_cents);
      if v_capture <= 0 then
        raise exception 'capture_amount_invalid: captureAmountCents (%) must be positive', v_capture;
      end if;
      if v_capture > v_auth.amount_cents then
        raise exception 'capture_amount_invalid: captureAmountCents (%) cannot exceed the authorized amount (%)',
          v_capture, v_auth.amount_cents;
      end if;
    else
      v_capture := 0;
    end if;

    v_entries := jsonb_build_array(
      jsonb_build_object('account_id', v_holds, 'amount_cents', -v_auth.amount_cents)
    );
    if v_capture > 0 then
      v_entries := v_entries || jsonb_build_array(jsonb_build_object(
        'account_id', public.system_account_id('Card Network Settlement'), 'amount_cents', v_capture));
    end if;
    if v_auth.amount_cents > v_capture then
      v_entries := v_entries || jsonb_build_array(jsonb_build_object(
        'account_id', v_auth.account_id, 'amount_cents', v_auth.amount_cents - v_capture));
    end if;

    v_transaction_id := public.post_transaction(
      public.derived_idempotency_key('card-auth', v_auth.idempotency_key, p_action),
      'Card authorization ' || v_auth.id || case when p_action = 'capture' then ' captured' else ' reversed' end,
      v_entries
    );
  end if;

  update public.card_authorizations
  set status = case when v_action = 'capture' then 'captured' else 'reversed' end,
      captured_amount_cents = nullif(v_capture, 0),
      settlement_transaction_id = v_transaction_id,
      settled_at = now()
  where id = p_authorization_id
  returning * into v_auth;

  return next v_auth;
end;
$$;
