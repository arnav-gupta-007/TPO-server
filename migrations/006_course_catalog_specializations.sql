alter table public.courses
  add column if not exists specializations text[] not null default '{}';

update public.courses
set specializations='{}'
where specializations is null;
