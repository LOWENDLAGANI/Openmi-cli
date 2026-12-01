-- Keep only the 5 most recent credit_ledger rows per user so the table stays small.

create or replace function public.trim_credit_ledger_to_last_5()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    delete from public.credit_ledger
    where id in (
        select id
        from public.credit_ledger
        where user_id = new.user_id
        order by created_at desc, id desc
        offset 5
    );
    return null;
end;
$$;

drop trigger if exists trg_trim_credit_ledger_last_5 on public.credit_ledger;
create trigger trg_trim_credit_ledger_last_5
    after insert on public.credit_ledger
    for each row
    execute function public.trim_credit_ledger_to_last_5();

-- One-time cleanup of existing rows beyond the latest 5 per user.
delete from public.credit_ledger
where id in (
    select id
    from (
        select id,
               row_number() over (partition by user_id order by created_at desc, id desc) as rn
        from public.credit_ledger
    ) ranked
    where rn > 5
);
