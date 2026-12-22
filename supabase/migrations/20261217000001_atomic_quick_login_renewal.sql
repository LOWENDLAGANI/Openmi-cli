begin;

lock table public.quick_login_codes in access exclusive mode;

-- Revoke ambiguous legacy codes; accounts with multiple rows must generate a fresh code.
delete from public.quick_login_codes
where user_id in (
    select user_id
    from public.quick_login_codes
    group by user_id
    having count(*) > 1
);

alter table public.quick_login_codes add unique (user_id);

create function public.replace_quick_login_code(
    p_user_id uuid,
    p_code_hash text,
    p_expires_at timestamptz
)
returns boolean
language sql
volatile
security invoker
set search_path = ''
as $$
    with replacement as (
        insert into public.quick_login_codes as current_code (user_id, code_hash, expires_at)
        values (p_user_id, p_code_hash, p_expires_at)
        on conflict (user_id) do update
        set code_hash = excluded.code_hash,
            expires_at = excluded.expires_at,
            created_at = excluded.created_at,
            used_at = null
        -- Never extend or reactivate a code if generation repeats its hash.
        where current_code.code_hash <> excluded.code_hash
        returning 1
    )
    select exists (select 1 from replacement);
$$;

revoke all on function public.replace_quick_login_code(uuid, text, timestamptz)
    from public, anon, authenticated;
grant execute on function public.replace_quick_login_code(uuid, text, timestamptz)
    to service_role;

commit;
