import { Router } from 'express';
import { z } from 'zod';
import { supabase, configured } from '../config/supabase.js';
import { requireAdmin } from '../middleware/auth.js';

export const bulkImports=Router();
const unavailable=(res)=>res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
const studentKey=z.string().trim().min(1).max(50);
async function studentsByScholarNumbers(rows){
  const numbers=[...new Set(rows.map(row=>row.scholar_number))], map=new Map();
  for(let i=0;i<numbers.length;i+=500){const {data,error}=await supabase.from('students').select('id,scholar_number').is('archived_at',null).in('scholar_number',numbers.slice(i,i+500));if(error)throw error;for(const student of data||[])map.set(student.scholar_number,student.id);}
  return map;
}
function duplicatePairs(rows,key){const seen=new Set();for(let index=0;index<rows.length;index++){const id=`${rows[index][key]}:${rows[index].scholar_number}`;if(seen.has(id))return index+2;seen.add(id);}return null;}

bulkImports.post('/attendance',requireAdmin,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const parsed=z.object({rows:z.array(z.object({drive_id:z.uuid(),scholar_number:studentKey,attendance_status:z.enum(['present','absent','excused']),selection_status:z.enum(['selected','not_selected']).optional().default('not_selected')})).min(1).max(500)}).safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Use 1 to 500 rows with drive_id, scholar_number, attendance_status (present, absent, or excused), and optional selection_status.',details:parsed.error.issues.slice(0,30).map(issue=>({row:Number(issue.path[1])+2,field:issue.path.slice(2).join('.'),message:issue.message}))}});
  const duplicate=duplicatePairs(parsed.data.rows,'drive_id');if(duplicate)return res.status(422).json({error:{code:'DUPLICATE_IMPORT_ROW',message:`Duplicate drive and student combination at row ${duplicate}.`}});
  try{
    const students=await studentsByScholarNumbers(parsed.data.rows),unknown=[...new Set(parsed.data.rows.filter(row=>!students.has(row.scholar_number)).map(row=>row.scholar_number))];
    if(unknown.length)return res.status(422).json({error:{code:'UNKNOWN_SCHOLAR_NUMBERS',message:`Student scholar numbers were not found: ${unknown.slice(0,20).join(', ')}`}});
    const values=parsed.data.rows.map(row=>({drive_id:row.drive_id,student_id:students.get(row.scholar_number),registration_status:'registered',attendance_status:row.attendance_status,selection_status:row.selection_status}));
    const {data,error}=await supabase.from('drive_registrations').upsert(values,{onConflict:'drive_id,student_id'}).select('id');
    if(error)return next(Object.assign(new Error('Attendance import failed. Check that drive IDs exist.'),{status:422,code:'IMPORT_FAILED'}));
    await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'attendance.imported',entity_type:'drive_registration',metadata:{count:data?.length||0}});
    res.status(201).json({data:{imported:data?.length||0}});
  }catch(error){next(Object.assign(new Error('Could not resolve attendance students.'),{status:400,code:'IMPORT_FAILED'}));}
});

bulkImports.post('/results',requireAdmin,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const parsed=z.object({rows:z.array(z.object({round_id:z.uuid(),scholar_number:studentKey,status:z.enum(['pending','selected','rejected','withdrawn']),notes:z.string().max(2000).optional().default('')})).min(1).max(500)}).safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Use 1 to 500 rows with round_id, scholar_number, status, and optional notes.',details:parsed.error.issues.slice(0,30).map(issue=>({row:Number(issue.path[1])+2,field:issue.path.slice(2).join('.'),message:issue.message}))}});
  const duplicate=duplicatePairs(parsed.data.rows,'round_id');if(duplicate)return res.status(422).json({error:{code:'DUPLICATE_IMPORT_ROW',message:`Duplicate round and student combination at row ${duplicate}.`}});
  try{
    const students=await studentsByScholarNumbers(parsed.data.rows),unknown=[...new Set(parsed.data.rows.filter(row=>!students.has(row.scholar_number)).map(row=>row.scholar_number))];
    if(unknown.length)return res.status(422).json({error:{code:'UNKNOWN_SCHOLAR_NUMBERS',message:`Student scholar numbers were not found: ${unknown.slice(0,20).join(', ')}`}});
    const values=parsed.data.rows.map(row=>({round_id:row.round_id,student_id:students.get(row.scholar_number),status:row.status,notes:row.notes,updated_by:req.user.id}));
    const {data,error}=await supabase.from('recruitment_progress').upsert(values,{onConflict:'round_id,student_id'}).select('id');
    if(error)return next(Object.assign(new Error('Result import failed. Check that round IDs exist.'),{status:422,code:'IMPORT_FAILED'}));
    await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'recruitment.results.imported',entity_type:'recruitment_progress',metadata:{count:data?.length||0}});
    res.status(201).json({data:{imported:data?.length||0}});
  }catch(error){next(Object.assign(new Error('Could not resolve result students.'),{status:400,code:'IMPORT_FAILED'}));}
});
