import { Router } from 'express';
import { z } from 'zod';
import { supabase, configured } from '../config/supabase.js';
import { requirePermission } from '../middleware/auth.js';

export const recruitment = Router();
const canRead = requirePermission('recruitment:read');
const canWrite = requirePermission('recruitment:write');
const processSchema = z.object({ organization_id: z.uuid(), name: z.string().trim().min(2).max(160), status: z.enum(['planning','active','completed','cancelled']).default('planning') });
const roundSchema = z.object({ name: z.string().trim().min(2).max(120), round_type: z.enum(['aptitude','technical','hr','group_discussion','other']).default('other'), scheduled_at: z.iso.datetime().nullable().optional() });
const roundPatchSchema = z.object({ name: z.string().trim().min(2).max(120).optional(), round_type: z.enum(['aptitude','technical','hr','group_discussion','other']).optional(), scheduled_at: z.iso.datetime().nullable().optional() }).refine(value=>Object.keys(value).length>0);
const configuredOr503=(req,res)=>!configured?res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}}):null;
const fail=(message,code='QUERY_FAILED')=>Object.assign(new Error(message),{status:400,code});

recruitment.get('/options',canRead,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const [organizations,students]=await Promise.all([
    supabase.from('organizations').select('id,name').is('archived_at',null).order('name'),
    supabase.from('students').select('id,full_name,scholar_number,email,batch,courses(name)').is('archived_at',null).order('full_name').limit(2000),
  ]);
  if(organizations.error||students.error)return next(fail('Recruitment options query failed'));
  res.json({data:{organizations:organizations.data||[],students:students.data||[]}});
});

recruitment.get('/',canRead,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const {data,error}=await supabase.from('recruitment_processes').select('id,name,status,created_at,organization_id,organizations(id,name),recruitment_rounds(id,name,round_order,round_type,scheduled_at,recruitment_progress(id,status,student_id))').order('created_at',{ascending:false}).limit(200);
  if(error)return next(fail('Could not load recruitment processes'));
  const rows=(data||[]).map(process=>({...process,recruitment_rounds:[...(process.recruitment_rounds||[])].sort((a,b)=>a.round_order-b.round_order).map(round=>({...round,counts:(round.recruitment_progress||[]).reduce((acc,row)=>({...acc,[row.status]:(acc[row.status]||0)+1}),{})}))}));
  res.json({data:rows});
});

recruitment.post('/',canWrite,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const parsed=processSchema.safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Enter a process name and organization.'}});
  const {data,error}=await supabase.from('recruitment_processes').insert({...parsed.data,created_by:req.user.id}).select('id,name,status,created_at,organization_id,organizations(id,name)').single();
  if(error)return next(fail('Could not create recruitment process','CREATE_FAILED'));
  await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'recruitment.process.created',entity_type:'recruitment_process',entity_id:data.id});
  res.status(201).json({data:{...data,recruitment_rounds:[]}});
});

recruitment.patch('/:id',canWrite,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=z.uuid().safeParse(req.params.id),body=z.object({name:z.string().trim().min(2).max(160).optional(),status:z.enum(['planning','active','completed','cancelled']).optional()}).refine(value=>Object.keys(value).length>0).safeParse(req.body);
  if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Check the process details.'}});
  const {data,error}=await supabase.from('recruitment_processes').update(body.data).eq('id',id.data).select('id,name,status,created_at,organization_id,organizations(id,name)').maybeSingle();
  if(error)return next(fail('Could not update recruitment process','UPDATE_FAILED'));
  if(!data)return res.status(404).json({error:{code:'NOT_FOUND',message:'Recruitment process not found.'}});
  res.json({data});
});

recruitment.post('/:id/rounds',canWrite,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=z.uuid().safeParse(req.params.id),body=roundSchema.safeParse(req.body);
  if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Check the interview round details.'}});
  const {data:last,error:lastError}=await supabase.from('recruitment_rounds').select('round_order').eq('process_id',id.data).order('round_order',{ascending:false}).limit(1).maybeSingle();
  if(lastError)return next(fail('Could not find the next round number'));
  const {data,error}=await supabase.from('recruitment_rounds').insert({process_id:id.data,round_order:(last?.round_order||0)+1,...body.data}).select().single();
  if(error)return next(fail('Could not add interview round','CREATE_FAILED'));
  res.status(201).json({data:{...data,counts:{}}});
});

recruitment.patch('/rounds/:roundId',canWrite,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=z.uuid().safeParse(req.params.roundId),body=roundPatchSchema.safeParse(req.body);
  if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Check the interview round details.'}});
  const {data,error}=await supabase.from('recruitment_rounds').update(body.data).eq('id',id.data).select().maybeSingle();
  if(error)return next(fail('Could not update interview round','UPDATE_FAILED'));
  if(!data)return res.status(404).json({error:{code:'NOT_FOUND',message:'Interview round not found.'}});
  res.json({data});
});

recruitment.get('/rounds/:roundId/students',canRead,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=z.uuid().safeParse(req.params.roundId);
  if(!id.success)return res.status(422).json({error:{code:'INVALID_ID',message:'Interview round ID is invalid.'}});
  const [students,progress]=await Promise.all([
    supabase.from('students').select('id,full_name,scholar_number,email,batch,courses(name)').is('archived_at',null).order('full_name').limit(2000),
    supabase.from('recruitment_progress').select('student_id,status,notes,updated_at').eq('round_id',id.data),
  ]);
  if(students.error||progress.error)return next(fail('Could not load round candidates'));
  const byStudent=new Map((progress.data||[]).map(row=>[row.student_id,row]));
  const search=String(req.query.search||'').trim().toLowerCase();
  const rows=(students.data||[]).filter(student=>!search||`${student.full_name} ${student.scholar_number} ${student.email||''}`.toLowerCase().includes(search)).map(student=>({ ...student, progress:byStudent.get(student.id)||null }));
  res.json({data:{items:rows,total:rows.length,counts:rows.reduce((acc,row)=>{const key=row.progress?.status||'not_started';acc[key]=(acc[key]||0)+1;return acc;},{})}});
});

recruitment.put('/rounds/:roundId/students/:studentId',canWrite,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const roundId=z.uuid().safeParse(req.params.roundId),studentId=z.uuid().safeParse(req.params.studentId),body=z.object({status:z.enum(['pending','selected','rejected','withdrawn']),notes:z.string().max(2000).optional().default('')}).safeParse(req.body);
  if(!roundId.success||!studentId.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Choose a valid candidate status.'}});
  const {data,error}=await supabase.from('recruitment_progress').upsert({round_id:roundId.data,student_id:studentId.data,...body.data,updated_by:req.user.id},{onConflict:'round_id,student_id'}).select().single();
  if(error)return next(fail('Could not save candidate progress','UPDATE_FAILED'));
  res.json({data});
});
