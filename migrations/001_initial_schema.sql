create extension if not exists pgcrypto;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null,
  role text not null default 'staff' check (role in ('admin','staff','viewer')),
  permissions text[] not null default '{}',
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.team_permissions (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  permission text not null,
  granted_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  unique(profile_id, permission)
);

create table if not exists public.courses (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  code text unique,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.students (
  id uuid primary key default gen_random_uuid(),
  full_name text not null check (length(trim(full_name)) between 2 and 160),
  scholar_number text not null unique,
  email text unique,
  phone text,
  course_id uuid references public.courses(id) on delete restrict,
  specialization text,
  batch smallint not null check (batch between 2000 and 2100),
  cgpa numeric(4,2) check (cgpa between 0 and 10),
  eligibility_status text not null default 'pending' check (eligibility_status in ('eligible','ineligible','pending')),
  placement_status text not null default 'unplaced' check (placement_status in ('unplaced','placed','internship','opted_out')),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  industry text,
  website text,
  contact_name text,
  contact_email text,
  contact_phone text,
  notes text,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.recruitment_processes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete restrict,
  name text not null,
  status text not null default 'planning' check (status in ('planning','active','completed','cancelled')),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.recruitment_rounds (
  id uuid primary key default gen_random_uuid(),
  process_id uuid not null references public.recruitment_processes(id) on delete cascade,
  name text not null,
  round_order integer not null check (round_order > 0),
  round_type text not null default 'other' check (round_type in ('aptitude','technical','hr','group_discussion','other')),
  scheduled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(process_id, round_order)
);

create table if not exists public.campus_drives (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete restrict,
  process_id uuid references public.recruitment_processes(id) on delete set null,
  title text not null,
  role text,
  drive_date date not null,
  deadline date,
  status text not null default 'upcoming' check (status in ('upcoming','active','completed','cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (deadline is null or deadline <= drive_date)
);

create table if not exists public.drive_course_eligibility (
  drive_id uuid not null references public.campus_drives(id) on delete cascade,
  course_id uuid not null references public.courses(id) on delete restrict,
  primary key(drive_id,course_id)
);

create table if not exists public.drive_batch_eligibility (
  drive_id uuid not null references public.campus_drives(id) on delete cascade,
  batch smallint not null check (batch between 2000 and 2100),
  primary key(drive_id,batch)
);

create table if not exists public.drive_registrations (
  id uuid primary key default gen_random_uuid(),
  drive_id uuid not null references public.campus_drives(id) on delete cascade,
  student_id uuid not null references public.students(id) on delete restrict,
  registration_status text not null default 'registered' check (registration_status in ('registered','withdrawn')),
  attendance_status text check (attendance_status in ('present','absent','excused')),
  registered_at timestamptz not null default now(),
  unique(drive_id, student_id)
);

create table if not exists public.offers (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.students(id) on delete restrict,
  organization_id uuid not null references public.organizations(id) on delete restrict,
  drive_id uuid references public.campus_drives(id) on delete set null,
  offer_type text not null default 'full_time' check (offer_type in ('full_time','internship')),
  status text not null default 'pending' check (status in ('pending','accepted','rejected','withdrawn')),
  ctc_lpa numeric(10,2) check (ctc_lpa is null or ctc_lpa >= 0),
  currency char(3) not null default 'INR',
  offered_on date,
  joining_date date,
  joining_status text not null default 'unknown' check (joining_status in ('unknown','joined','not_joined')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.recruitment_progress (
  id uuid primary key default gen_random_uuid(),
  round_id uuid not null references public.recruitment_rounds(id) on delete cascade,
  student_id uuid not null references public.students(id) on delete restrict,
  status text not null default 'pending' check (status in ('pending','selected','rejected','withdrawn')),
  notes text,
  updated_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(round_id,student_id)
);

create table if not exists public.audit_logs (
  id bigint generated always as identity primary key,
  actor_id uuid references public.profiles(id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id uuid,
  metadata jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create index if not exists students_batch_status_idx on public.students(batch,placement_status) where archived_at is null;
create index if not exists students_course_batch_idx on public.students(course_id,batch) where archived_at is null;
create index if not exists students_name_search_idx on public.students using gin(to_tsvector('simple',full_name));
create index if not exists offers_student_idx on public.offers(student_id);
create index if not exists offers_org_status_idx on public.offers(organization_id,status);
create index if not exists drives_date_status_idx on public.campus_drives(drive_date,status);
create index if not exists registrations_student_idx on public.drive_registrations(student_id);
create index if not exists recruitment_progress_student_idx on public.recruitment_progress(student_id,status);
create index if not exists audit_logs_created_idx on public.audit_logs(created_at desc);

create or replace function public.set_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end;
$$;

do $$
declare table_name text;
begin
  foreach table_name in array array['profiles','courses','students','organizations','recruitment_processes','recruitment_rounds','campus_drives','offers','recruitment_progress'] loop
    execute format('drop trigger if exists set_updated_at on public.%I',table_name);
    execute format('create trigger set_updated_at before update on public.%I for each row execute function public.set_updated_at()',table_name);
  end loop;
end;
$$;

alter table public.profiles enable row level security;
alter table public.team_permissions enable row level security;
alter table public.courses enable row level security;
alter table public.students enable row level security;
alter table public.organizations enable row level security;
alter table public.recruitment_processes enable row level security;
alter table public.recruitment_rounds enable row level security;
alter table public.campus_drives enable row level security;
alter table public.drive_course_eligibility enable row level security;
alter table public.drive_batch_eligibility enable row level security;
alter table public.drive_registrations enable row level security;
alter table public.offers enable row level security;
alter table public.recruitment_progress enable row level security;
alter table public.audit_logs enable row level security;

-- Business access is mediated by the authenticated Express API. No anon/authenticated
-- table policies are granted; server credentials stay exclusively in server env.
