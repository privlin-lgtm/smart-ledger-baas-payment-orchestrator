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
--    identical; anything else raises idempotency_key_conflict. (The API also namespaces
--    derived keys and rejects ':' in caller keys, so a collision can't be produced at all.)

-- True when an existing transaction's entries are exactly p_entries (same accounts and
-- amounts, any order).
create or replace function public.transaction_entries_match(p_transaction_id uuid, p_entries jsonb)
returns boolean
language sql
stable
set search_path = ''
as $$
  select
    coalesce(
      (select array_agg(row(le.account_id, le.amount_cents)::text order by le.account_id, le.amount_cents)
       from public.ledger_entries le
       where le.transaction_id = p_transaction_id),
      '{}'::text[]
    )
    =
    coalesce(
      (select array_agg(
                row((e->>'account_id')::uuid, (e->>'amount_cents')::bigint)::text
                order by (e->>'account_id')::uuid, (e->>'amount_cents')::bigint)
       from jsonb_array_elements(p_entries) e),
      '{}'::text[]
    );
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
  v_existing_id uuid;
  v_sum bigint;
begin
  select id into v_existing_id from public.transactions where idempotency_key = p_idempotency_key;
  if v_existing_id is not null then
    if not public.transaction_entries_match(v_existing_id, p_entries) then
      raise exception 'idempotency_key_conflict: key % was already used for a different transaction', p_idempotency_key;
    end if;
    return v_existing_id;
  end if;

  if jsonb_array_length(p_entries) < 2 then
    raise exception 'a transaction requires at least two ledger entries';
  end if;

  select coalesce(sum((entry->>'amount_cents')::bigint), 0)
  into v_sum
  from jsonb_array_elements(p_entries) as entry;

  if v_sum <> 0 then
    raise exception 'ledger entries must sum to zero, got %', v_sum;
  end if;

  insert into public.transactions (idempotency_key, description, reversal_of)
  values (p_idempotency_key, p_description, p_reversal_of)
  returning id into v_transaction_id;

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

create or replace function public.post_guarded_debit(
  p_idempotency_key text,
  p_description text,
  p_debit_account_id uuid,
  p_credit_account_id uuid,
  p_amount_cents bigint
) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_balance bigint;
  v_entries jsonb;
begin
  v_entries := jsonb_build_array(
    jsonb_build_object('account_id', p_debit_account_id, 'amount_cents', -p_amount_cents),
    jsonb_build_object('account_id', p_credit_account_id, 'amount_cents', p_amount_cents)
  );

  -- A replay of this exact hold returns the original id (post_transaction checks the
  -- entries match and raises idempotency_key_conflict otherwise). The balance check is
  -- skipped only for a true replay, whose funds were already checked and held.
  if exists (select 1 from public.transactions where idempotency_key = p_idempotency_key) then
    return public.post_transaction(p_idempotency_key, p_description, v_entries);
  end if;

  select balance_cents into v_balance from public.accounts where id = p_debit_account_id for update;
  if v_balance is null then
    raise exception 'account % not found', p_debit_account_id;
  end if;
  if v_balance < p_amount_cents then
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

-- Settle or fail a processing payout. Returns the payout row (no row if the id is unknown).
-- A payout already out of 'processing' is returned unchanged and nothing is posted.
create or replace function public.settle_payout(
  p_payout_id uuid,
  p_outcome text,
  p_failure_reason text default null,
  p_external_reference text default null
) returns setof public.payouts
language plpgsql
set search_path = ''
as $$
declare
  v_payout public.payouts;
  v_clearing uuid;
  v_transaction_id uuid;
begin
  if p_outcome not in ('settled', 'failed') then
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

  if p_outcome = 'settled' then
    v_transaction_id := public.post_transaction(
      'payout:' || v_payout.idempotency_key || ':settle',
      'Payout ' || v_payout.id || ' settled via simulated bank rail',
      jsonb_build_array(
        jsonb_build_object('account_id', v_clearing, 'amount_cents', -v_payout.amount_cents),
        jsonb_build_object('account_id', public.system_account_id('External Bank Rail'), 'amount_cents', v_payout.amount_cents)
      )
    );
    update public.payouts
    set status = 'settled',
        settlement_transaction_id = v_transaction_id,
        external_reference = coalesce(p_external_reference, 'sim_' || gen_random_uuid()),
        settled_at = now()
    where id = p_payout_id
    returning * into v_payout;
  else
    v_transaction_id := public.post_transaction(
      'payout:' || v_payout.idempotency_key || ':fail',
      'Payout ' || v_payout.id || ' failed: ' || coalesce(p_failure_reason, 'unknown'),
      jsonb_build_array(
        jsonb_build_object('account_id', v_clearing, 'amount_cents', -v_payout.amount_cents),
        jsonb_build_object('account_id', v_payout.account_id, 'amount_cents', v_payout.amount_cents)
      )
    );
    update public.payouts
    set status = 'failed',
        settlement_transaction_id = v_transaction_id,
        failure_reason = coalesce(p_failure_reason, 'unknown'),
        failed_at = now()
    where id = p_payout_id
    returning * into v_payout;
  end if;

  return next v_payout;
end;
$$;

-- Capture (optionally partially) or reverse an authorized card authorization. Returns the
-- row (no row if the id is unknown). One no longer 'authorized' is returned unchanged.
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
  v_holds uuid;
  v_capture bigint;
  v_release bigint;
  v_entries jsonb;
  v_transaction_id uuid;
begin
  if p_action not in ('capture', 'reverse') then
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

  if p_action = 'capture' then
    v_capture := coalesce(p_capture_amount_cents, v_auth.amount_cents);
    if v_capture <= 0 or v_capture > v_auth.amount_cents then
      raise exception 'capture_amount_invalid: captureAmountCents (%) cannot exceed the authorized amount (%)',
        v_capture, v_auth.amount_cents;
    end if;
    v_release := v_auth.amount_cents - v_capture;
    v_entries := jsonb_build_array(
      jsonb_build_object('account_id', v_holds, 'amount_cents', -v_auth.amount_cents),
      jsonb_build_object('account_id', public.system_account_id('Card Network Settlement'), 'amount_cents', v_capture)
    );
    if v_release > 0 then
      v_entries := v_entries || jsonb_build_array(
        jsonb_build_object('account_id', v_auth.account_id, 'amount_cents', v_release)
      );
    end if;
    v_transaction_id := public.post_transaction(
      'card-auth:' || v_auth.idempotency_key || ':capture',
      'Card authorization ' || v_auth.id || ' captured',
      v_entries
    );
    update public.card_authorizations
    set status = 'captured',
        captured_amount_cents = v_capture,
        settlement_transaction_id = v_transaction_id,
        settled_at = now()
    where id = p_authorization_id
    returning * into v_auth;
  else
    v_transaction_id := public.post_transaction(
      'card-auth:' || v_auth.idempotency_key || ':reverse',
      'Card authorization ' || v_auth.id || ' reversed',
      jsonb_build_array(
        jsonb_build_object('account_id', v_holds, 'amount_cents', -v_auth.amount_cents),
        jsonb_build_object('account_id', v_auth.account_id, 'amount_cents', v_auth.amount_cents)
      )
    );
    update public.card_authorizations
    set status = 'reversed',
        settlement_transaction_id = v_transaction_id,
        settled_at = now()
    where id = p_authorization_id
    returning * into v_auth;
  end if;

  return next v_auth;
end;
$$;
