alter table public.courses add column if not exists school text;
alter table public.courses add column if not exists level text;
alter table public.courses drop constraint if exists courses_level_check;
alter table public.courses add constraint courses_level_check check (level is null or level in ('UG','PG'));

alter table public.students add column if not exists barred_from_drives boolean not null default false;
alter table public.students drop constraint if exists students_placement_status_check;
alter table public.students add constraint students_placement_status_check check (placement_status in (
  'unplaced','placed','internship','opted_out','placed_joined','placed_not_joined','placed_left','not_placed','withdrawn','debarred'
));

alter table public.offers add column if not exists joining_status text not null default 'unknown';
alter table public.offers drop constraint if exists offers_joining_status_check;
alter table public.offers add constraint offers_joining_status_check check (joining_status in ('unknown','joined','not_joined','left'));

alter table public.organizations add column if not exists highest_package_lpa numeric(10,2) check (highest_package_lpa is null or highest_package_lpa >= 0);
create index if not exists courses_school_level_idx on public.courses(school,level);
create index if not exists students_drive_barred_idx on public.students(barred_from_drives) where archived_at is null;
