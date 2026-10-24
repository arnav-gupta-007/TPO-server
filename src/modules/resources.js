import { Router } from 'express';
import { supabase, configured } from '../config/supabase.js';
import { requirePermission } from '../middleware/auth.js';
import { z } from 'zod';

export const resources = Router();
const routes = { offers:'offers', 'campus-drives':'campus_drives' };
const driveRead=(req,res,next)=>req.user?.role==='admin'||req.user?.permissions?.some(value=>['drives:read','drives:write','recruitment:read'].includes(value))?next():res.status(403).json({error:{code:'FORBIDDEN',message:'You do not have permission to perform this action.'}});
for (const [path,table] of Object.entries(routes)) resources.get(`/${path}`, path==='campus-drives'?driveRead:requirePermission(`${path}:read`), async (req,res,next)=>{
  if(!configured)return res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
  const selection=table==='offers'?'*,organizations(name),students(full_name)':table==='campus_drives'?'*,organizations(name),drive_registrations(id),drive_eligible_students(id,status),drive_course_eligibility(course_id,courses(name)),drive_batch_eligibility(batch)':'*';
  let result=await supabase.from(table).select(selection).order('created_at',{ascending:false}).limit(table==='campus_drives'?1000:100);
  let eligibilitySchemaReady=true;
  if(table==='campus_drives'&&result.error&&/drive_eligible_students|relationship.*not found|schema cache/i.test(result.error.message||'')){
    eligibilitySchemaReady=false;
    result=await supabase.from(table).select('*,organizations(name),drive_registrations(id),drive_course_eligibility(course_id,courses(name)),drive_batch_eligibility(batch)').order('created_at',{ascending:false}).limit(1000);
  }
  if(result.error)return next(Object.assign(new Error(result.error.message||'Query failed'),{status:400,code:eligibilitySchemaReady?'QUERY_FAILED':'RECRUITMENT_MIGRATION_REQUIRED'}));
  res.json({data:table==='campus_drives'?(result.data||[]).map(row=>({...row,eligibility_schema_ready:eligibilitySchemaReady})):result.data});
});

const driveSchema=z.object({
  organization_id:z.uuid(),process_id:z.uuid().nullable().optional(),title:z.string().trim().min(2).max(180),purpose:z.string().trim().max(2000).nullable().optional(),role:z.string().trim().max(200).nullable().optional(),
  drive_date:z.iso.date(),deadline:z.iso.date().nullable().optional(),registration_opens_at:z.iso.datetime().nullable().optional(),registration_closes_at:z.iso.datetime().nullable().optional(),package_lpa:z.number().min(0).nullable().optional(),status:z.enum(['upcoming','active','completed','cancelled']).default('upcoming'),
  eligible_course_ids:z.array(z.uuid()).max(200).default([]),eligible_batches:z.array(z.number().int().min(1950).max(2100)).max(50).default([]),
}).refine(value=>!value.deadline||value.deadline<=value.drive_date,{path:['deadline'],message:'Deadline must be on or before the drive date.'}).refine(value=>!value.registration_opens_at||!value.registration_closes_at||new Date(value.registration_opens_at)<new Date(value.registration_closes_at),{path:['registration_closes_at'],message:'Registration must open before it closes.'});

resources.get('/campus-drives/options',requirePermission('drives:write'),async(req,res,next)=>{
  if(!configured)return res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
  const [courses,students]=await Promise.all([
    supabase.from('courses').select('id,name,code,level').eq('active',true).order('level').order('name'),
    supabase.from('students').select('batch').is('archived_at',null).not('batch','is',null).limit(10000),
  ]);
  if(courses.error||students.error)return next(Object.assign(new Error('Could not load drive eligibility options.'),{status:400,code:'QUERY_FAILED'}));
  const batches=[...new Set((students.data||[]).map(row=>Number(row.batch)).filter(Number.isInteger))].sort((a,b)=>a-b);
  res.json({data:{courses:courses.data||[],batches}});
});

resources.post('/campus-drives',requirePermission('drives:write'),async(req,res,next)=>{
  if(!configured)return res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
  const parsed=driveSchema.safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Check the campus drive details.',details:parsed.error.issues.map(issue=>({field:issue.path.join('.'),message:issue.message}))}});
  const {eligible_course_ids,eligible_batches,...drive}=parsed.data;
  const {data,error}=await supabase.from('campus_drives').insert(drive).select('*,organizations(name),drive_registrations(id)').single();
  if(error)return next(Object.assign(new Error('Could not create campus drive.'),{status:400,code:'CREATE_FAILED'}));
  const [courseResult,batchResult]=await Promise.all([
    eligible_course_ids.length?supabase.from('drive_course_eligibility').insert(eligible_course_ids.map(course_id=>({drive_id:data.id,course_id}))):Promise.resolve({error:null}),
    eligible_batches.length?supabase.from('drive_batch_eligibility').insert(eligible_batches.map(batch=>({drive_id:data.id,batch}))):Promise.resolve({error:null}),
  ]);
  if(courseResult.error||batchResult.error){await supabase.from('campus_drives').delete().eq('id',data.id);return next(Object.assign(new Error('Could not save drive eligibility. No drive was created.'),{status:400,code:'ELIGIBILITY_SAVE_FAILED'}));}
  await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'campus_drive.created',entity_type:'campus_drive',entity_id:data.id});
  res.status(201).json({data:{...data,eligible_course_ids,eligible_batches}});
});

const drivePatchSchema=z.object({
  title:z.string().trim().min(2).max(180).optional(),
  purpose:z.string().trim().max(2000).nullable().optional(),
  role:z.string().trim().max(200).nullable().optional(),
  drive_date:z.iso.date().optional(),
  package_lpa:z.number().min(0).nullable().optional(),
  status:z.enum(['upcoming','active','completed','cancelled']).optional(),
}).refine(value=>Object.keys(value).length>0);

resources.patch('/campus-drives/:id',requirePermission('drives:write'),async(req,res,next)=>{
  if(!configured)return res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
  const id=z.uuid().safeParse(req.params.id),body=drivePatchSchema.safeParse(req.body);
  if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Check the drive details.'}});
  const {data,error}=await supabase.from('campus_drives').update(body.data).eq('id',id.data).select('*,organizations(name)').maybeSingle();
  if(error)return next(Object.assign(new Error(error.message||'Could not update campus drive.'),{status:400,code:'UPDATE_FAILED'}));
  if(!data)return res.status(404).json({error:{code:'NOT_FOUND',message:'Campus drive was not found.'}});
  await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'campus_drive.updated',entity_type:'campus_drive',entity_id:id.data,metadata:{changes:body.data}});
  res.json({data});
});
