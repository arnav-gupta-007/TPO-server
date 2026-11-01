import { Router } from 'express';
import { z } from 'zod';
import { supabase, configured } from '../config/supabase.js';
import { requireAdmin, requirePermission } from '../middleware/auth.js';

export const courses=Router();
const schools=['Management','IT','Commerce','Law'];
const courseSchema=z.object({
  name:z.string().trim().min(2).max(120),
  code:z.string().trim().max(40).optional().default(''),
  school:z.enum(schools).nullable().optional(),
  level:z.enum(['UG','PG']),
  specializations:z.array(z.string().trim().min(1).max(120)).max(50),
});
const selection='id,name,code,school,level,specializations,active,created_at';
const legacySelection='id,name,code,school,level,active,created_at';
const unavailable=res=>res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
const normalizeSpecializations=values=>[...new Set(values.map(value=>value.trim()).filter(Boolean))];
const missingSpecializationColumn=error=>error?.code==='42703'||error?.code==='PGRST204'||/specializations.*(does not exist|schema cache)|column.*specializations/i.test(error?.message||'');

courses.get('/',requirePermission('students:read'),async(req,res,next)=>{
  if(!configured)return unavailable(res);
  let {data,error}=await supabase.from('courses').select(selection).order('level').order('name');
  let specializationsEnabled=true;
  if(error&&missingSpecializationColumn(error)){
    const fallback=await supabase.from('courses').select(legacySelection).order('level').order('name');
    data=fallback.data;error=fallback.error;specializationsEnabled=false;
    if(data)data=data.map(course=>({...course,specializations:[]}));
  }
  if(error)return next(Object.assign(new Error('Could not load the course catalog.'),{status:400,code:'COURSE_QUERY_FAILED'}));
  res.json({data:{courses:data||[],schools,specializationsEnabled}});
});

courses.post('/',requireAdmin,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const parsed=courseSchema.safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:parsed.error.issues[0]?.message||'Check the course details.'}});
  const body=parsed.data;
  const {data,error}=await supabase.from('courses').insert({name:body.name,code:body.code||null,school:body.school||null,level:body.level,specializations:normalizeSpecializations(body.specializations),active:true}).select(selection).single();
  if(error){if(missingSpecializationColumn(error))return res.status(503).json({error:{code:'COURSE_MIGRATION_REQUIRED',message:'Apply migration 006_course_catalog_specializations.sql in Supabase before adding courses.'}});if(error.code==='23505')return res.status(409).json({error:{code:'DUPLICATE_COURSE',message:'A course with that name or code already exists.'}});return next(Object.assign(new Error('Could not create the course.'),{status:400,code:'COURSE_CREATE_FAILED'}));}
  await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'course.created',entity_type:'course',entity_id:data.id,metadata:{name:data.name,level:data.level}});
  res.status(201).json({data});
});

courses.patch('/:id',requireAdmin,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const id=z.uuid().safeParse(req.params.id);
  const bodySchema=courseSchema.partial().extend({active:z.boolean().optional()}).refine(value=>Object.keys(value).length>0);
  const parsed=bodySchema.safeParse(req.body);
  if(!id.success||!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:parsed.success?'Invalid course ID.':parsed.error.issues[0]?.message||'Check the course details.'}});
  const body={...parsed.data};
  if(body.specializations)body.specializations=normalizeSpecializations(body.specializations);
  if(body.code!==undefined)body.code=body.code||null;
  if(body.school!==undefined)body.school=body.school||null;
  const {data,error}=await supabase.from('courses').update(body).eq('id',id.data).select(selection).maybeSingle();
  if(error){if(missingSpecializationColumn(error))return res.status(503).json({error:{code:'COURSE_MIGRATION_REQUIRED',message:'Apply migration 006_course_catalog_specializations.sql in Supabase before editing course specializations.'}});if(error.code==='23505')return res.status(409).json({error:{code:'DUPLICATE_COURSE',message:'A course with that name or code already exists.'}});return next(Object.assign(new Error('Could not update the course.'),{status:400,code:'COURSE_UPDATE_FAILED'}));}
  if(!data)return res.status(404).json({error:{code:'NOT_FOUND',message:'Course not found.'}});
  await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'course.updated',entity_type:'course',entity_id:data.id,metadata:{name:data.name,level:data.level,active:data.active}});
  res.json({data});
});

courses.delete('/:id',requireAdmin,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const id=z.uuid().safeParse(req.params.id);
  if(!id.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Invalid course ID.'}});
  const {data,error}=await supabase.rpc('delete_course_cascade',{p_course_id:id.data,p_actor_id:req.user.id});
  if(error){
    if(error.code==='PGRST202'||error.code==='42883')return res.status(503).json({error:{code:'COURSE_DELETE_MIGRATION_REQUIRED',message:'Apply migration 017_course_delete.sql before deleting courses.'}});
    if(error.code==='P0002')return res.status(404).json({error:{code:'NOT_FOUND',message:'Course not found.'}});
    return next(Object.assign(new Error('Could not delete the course and its linked records.'),{status:400,code:'COURSE_DELETE_FAILED'}));
  }
  res.json({data});
});
