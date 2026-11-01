import { Router } from 'express';
import { z } from 'zod';
import { supabase, configured } from '../config/supabase.js';
import { requirePermission, requireAdmin } from '../middleware/auth.js';

export const students = Router();
const maybeText=z.string().trim().max(2000).nullable().optional();
const maybeYear=z.number().int().min(1950).max(2100).nullable().optional();
const maybePercent=z.number().min(0).max(100).nullable().optional();
const studentSchema = z.object({
  full_name:z.string().trim().min(2).max(160),scholar_number:z.string().trim().min(1).max(50),
  email:z.union([z.email(),z.literal(''),z.null()]).optional(),phone:z.string().max(30).nullable().optional(),
  course_id:z.uuid().nullable().optional(),batch:z.number().int().min(1950).max(2100).nullable().optional(),
  specialization:z.string().max(120).nullable().optional(),cgpa:z.number().min(0).max(10).nullable().optional(),
  section:z.string().max(80).nullable().optional(),alternate_mobile:z.string().max(30).nullable().optional(),
  special_status:z.string().max(120).nullable().optional(),barred_from_drives:z.boolean().optional(),debarment_reason:z.string().max(2000).nullable().optional(),
  gender:z.enum(['female','male','other','prefer_not_to_say']).nullable().optional(),date_of_birth:z.iso.date().nullable().optional(),
  father_name:z.string().max(160).nullable().optional(),father_contact:z.string().max(30).nullable().optional(),permanent_address:z.string().max(2000).nullable().optional(),
  class_10_yop:maybeYear,class_10_percentage:maybePercent,class_12_yop:maybeYear,class_12_percentage:maybePercent,
  graduation_course:z.string().max(160).nullable().optional(),graduation_percentage:maybePercent,home_town:z.string().max(160).nullable().optional(),
  active_backlogs:z.number().int().min(0).nullable().optional(),historical_backlogs:z.number().int().min(0).nullable().optional(),
  internship_organization:z.string().max(200).nullable().optional(),resume_url:z.union([z.url(),z.literal(''),z.null()]).optional(),
  eligibility_status:z.enum(['eligible','ineligible','pending']).optional(),placement_status:z.enum(['unplaced','placed','internship','opted_out','placed_joined','placed_not_joined','placed_left','not_placed','withdrawn','debarred']).optional(),
});
const offerSchema=z.object({id:z.uuid().optional(),organization_id:z.uuid(),role:z.string().max(200).nullable().optional(),ctc_lpa:z.number().min(0).nullable().optional(),offered_on:z.iso.date().nullable().optional(),status:z.enum(['pending','accepted','rejected','withdrawn']).default('pending')});
const studentRecordSchema=studentSchema.extend({offers:z.array(offerSchema).max(100).optional()});
const studentPatchSchema=studentRecordSchema.partial().refine(value=>Object.keys(value).length>0,'At least one field is required.');

students.get('/options',requirePermission('students:write'),async(req,res)=>{
  if(!configured)return res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
  const [courses,organizations]=await Promise.all([
    (async()=>{
      let result=await supabase.from('courses').select('id,name,code,level,specializations').eq('active',true).order('level').order('name');
      if(result.error&&(result.error.code==='42703'||result.error.code==='PGRST204'||/specializations.*(does not exist|schema cache)|column.*specializations/i.test(result.error.message||''))){
        result=await supabase.from('courses').select('id,name,code,level').eq('active',true).order('level').order('name');
        result.data=(result.data||[]).map(course=>({...course,specializations:[]}));
      }
      return result;
    })(),
    supabase.from('organizations').select('id,name').is('archived_at',null).order('name'),
  ]);
  if(courses.error||organizations.error)return res.status(400).json({error:{code:'QUERY_FAILED',message:'Could not load student form options.'}});
  res.json({data:{courses:courses.data||[],organizations:organizations.data||[]}});
});

students.get('/', requirePermission('students:read'), async (req, res) => {
  if (!configured) return res.status(503).json({ error: { code: 'SERVICE_NOT_CONFIGURED', message: 'Database connection is not configured.' } });
  const page = Math.max(1, Number(req.query.page) || 1), limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  let query = supabase.from('students').select('id,full_name,scholar_number,email,course_id,courses(name),batch,specialization,cgpa,eligibility_status,placement_status,created_at', { count:'exact' }).is('archived_at',null);
  if (req.query.search) { const term=String(req.query.search).replace(/[,%()_*"\\]/g,''); query = query.or(`full_name.ilike.%${term}%,scholar_number.ilike.%${term}%,email.ilike.%${term}%`); }
  if (req.query.batch) query = query.eq('batch', Number(req.query.batch));
  const { data, error, count } = await query.order('full_name').range((page-1)*limit,page*limit-1);
  if (error) return res.status(400).json({ error: { code:'QUERY_FAILED', message:'Could not load student records.' } });
  res.json({ data: { items:data, page, limit, total:count, pages:Math.ceil((count||0)/limit) } });
});

students.get('/:id',requirePermission('students:read'),async(req,res,next)=>{
  const parsed=z.uuid().safeParse(req.params.id);
  if(!parsed.success)return res.status(400).json({error:{code:'INVALID_ID',message:'Student ID is invalid.'}});
  const [{data,error},{data:driveRegistrations,error:driveError}]=await Promise.all([
    supabase.from('students').select('*,courses(id,name,level),offers(id,organization_id,drive_id,role,ctc_lpa,offered_on,status,organizations(name))').eq('id',parsed.data).is('archived_at',null).maybeSingle(),
    supabase.from('drive_registrations').select('id,drive_id,registration_status,registered_at,attendance_status,selection_status,campus_drives(id,title,role,drive_date,organizations(name))').eq('student_id',parsed.data).order('registered_at',{ascending:false}),
  ]);
  if(error||driveError)return next(Object.assign(new Error('Student detail query failed'),{status:400,code:'QUERY_FAILED'}));
  if(!data)return res.status(404).json({error:{code:'NOT_FOUND',message:'Student record was not found.'}});
  res.json({data:{...data,drive_registrations:driveRegistrations||[]}});
});

students.post('/', requirePermission('students:write'), async (req,res,next) => {
  const parsed = studentRecordSchema.safeParse(req.body);
  if (!parsed.success) return res.status(422).json({ error:{ code:'VALIDATION_ERROR', message:'Please check the student details.', details:parsed.error.issues.map(i=>({field:i.path.join('.'),message:i.message})) } });
  const {offers=[],...body}=parsed.data;
  const {data,error}=await supabase.rpc('save_student_record',{p_student:body,p_student_id:null,p_offers:offers});
  if(error){ if(error.code==='23505')return res.status(409).json({error:{code:'DUPLICATE_STUDENT',message:'Scholar number or email already exists.'}}); if(error.code==='23503')return res.status(422).json({error:{code:'INVALID_REFERENCE',message:'Choose a valid course and company.'}}); return next(Object.assign(new Error(error.message||'Student create failed'),{status:400,code:'CREATE_FAILED'})); }
  await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'student.created',entity_type:'student',entity_id:data.id,metadata:{scholar_number:data.scholar_number}});
  res.status(201).json({data});
});

students.patch('/archive',requirePermission('students:write'),async(req,res,next)=>{
  const parsed=z.object({ids:z.array(z.uuid()).min(1).max(500)}).safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Select between 1 and 500 students to archive.'}});
  const {data,error}=await supabase.from('students').update({archived_at:new Date().toISOString()}).in('id',parsed.data.ids).is('archived_at',null).select('id');
  if(error)return next(Object.assign(new Error('Student archive failed'),{status:400,code:'ARCHIVE_FAILED'}));
  await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'student.archived.bulk',entity_type:'student',metadata:{ids:(data||[]).map(x=>x.id)}});
  res.json({data:{archived:(data||[]).length,ids:(data||[]).map(x=>x.id)}});
});

students.delete('/:id',requireAdmin,async(req,res,next)=>{
  if(!configured)return res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
  const id=z.uuid().safeParse(req.params.id);
  if(!id.success)return res.status(422).json({error:{code:'INVALID_ID',message:'Student ID is invalid.'}});
  const {data,error}=await supabase.rpc('delete_student_cascade',{p_student_id:id.data,p_actor_id:req.user.id});
  if(error){
    if(error.code==='PGRST202'||error.code==='42883')return res.status(503).json({error:{code:'STUDENT_DELETE_MIGRATION_REQUIRED',message:'Apply migration 019_student_delete.sql before deleting students.'}});
    if(error.code==='P0002')return res.status(404).json({error:{code:'NOT_FOUND',message:'Student record was not found.'}});
    return next(Object.assign(new Error('Could not delete the student and linked records.'),{status:400,code:'STUDENT_DELETE_FAILED'}));
  }
  res.json({data});
});

students.post('/import',requireAdmin,async(req,res,next)=>{
  if(!configured)return res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
  const parsed=z.object({rows:z.array(studentSchema).min(1).max(500)}).safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Import must contain 1 to 500 valid student rows.',details:parsed.error.issues.slice(0,30).map(issue=>({row:Number(issue.path[1])+2,field:issue.path.slice(2).join('.'),message:issue.message}))}});
  const rows=parsed.data.rows.map(row=>Object.fromEntries(Object.entries(row).filter(([,value])=>value!==''&&value!==undefined)));
  const seenScholar=new Set(),seenEmail=new Set();
  for(let i=0;i<rows.length;i++){
    const row=rows[i],email=row.email?.toLowerCase();
    if(seenScholar.has(row.scholar_number)||(email&&seenEmail.has(email)))return res.status(422).json({error:{code:'DUPLICATE_IMPORT_ROW',message:`The spreadsheet contains a duplicate identifier at row ${i+2}.`}});
    seenScholar.add(row.scholar_number);if(email)seenEmail.add(email);
  }
  const {data,error}=await supabase.from('students').insert(rows).select('id');
  if(error){
    if(error.code==='23505')return res.status(409).json({error:{code:'DUPLICATE_STUDENT',message:'One or more scholar numbers or emails already exist.'}});
    if(error.code==='23503')return res.status(422).json({error:{code:'INVALID_REFERENCE',message:'One or more course IDs do not exist. Check the course_id values and retry.'}});
    if(error.code==='23514')return res.status(422).json({error:{code:'STUDENT_CONSTRAINT_VIOLATION',message:'One or more student values violate a database rule. Check batch years, percentages, CGPA, and status values.'}});
    if(['22P02','22007','22008'].includes(error.code))return res.status(422).json({error:{code:'INVALID_STUDENT_VALUE',message:'A student value has an invalid number, date, or format. Review the CSV values and retry.'}});
    if(error.code==='22001')return res.status(422).json({error:{code:'STUDENT_VALUE_TOO_LONG',message:'A student value exceeds the maximum length allowed by the database.'}});
    if(error.code==='42703'||error.code==='PGRST204')return res.status(503).json({error:{code:'DATABASE_SCHEMA_OUTDATED',message:'The database is missing student import fields. Apply the latest server migrations, then retry.'}});
    console.error(JSON.stringify({level:'error',message:'Student bulk import database failure',path:req.path,requestId:req.id,databaseCode:error.code||null,databaseMessage:error.message||null,databaseDetails:error.details||null}));
    return next(Object.assign(new Error('Student import failed due to a database error.'),{status:500,code:'IMPORT_FAILED'}));
  }
  await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'student.imported',entity_type:'student',metadata:{count:data?.length||0}});
  res.status(201).json({data:{imported:data?.length||0}});
});

students.patch('/:id',requirePermission('students:write'),async(req,res,next)=>{
  const parsed=z.object({id:z.uuid()}).safeParse(req.params);
  const body=studentPatchSchema.safeParse(req.body);
  if(!parsed.success)return res.status(400).json({error:{code:'INVALID_ID',message:'Student ID is invalid.'}});
  if(!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Please check the student details.',details:body.error.issues.map(issue=>({field:issue.path.join('.'),message:issue.message}))}});
  const {offers,...values}=body.data;
  const {data,error}=await supabase.rpc('save_student_record',{p_student:values,p_student_id:parsed.data.id,p_offers:offers??null});
  if(error){if(error.code==='23505')return res.status(409).json({error:{code:'DUPLICATE_STUDENT',message:'Scholar number or email already exists.'}});if(error.code==='23503')return res.status(422).json({error:{code:'INVALID_REFERENCE',message:'Choose a valid course and company.'}});if(error.message?.includes('Student record not found'))return res.status(404).json({error:{code:'NOT_FOUND',message:'Student record was not found.'}});return next(Object.assign(new Error(error.message||'Student update failed'),{status:400,code:'UPDATE_FAILED'}));}
  await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'student.updated',entity_type:'student',entity_id:data.id});
  res.json({data});
});
