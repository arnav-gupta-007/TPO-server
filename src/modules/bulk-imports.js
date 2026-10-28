import { Router } from 'express';
import { z } from 'zod';
import { supabase, configured } from '../config/supabase.js';
import { requireAdmin } from '../middleware/auth.js';
import { resetLaterRoundProgress, syncDriveOfferForStudent } from './recruitment.js';

export const bulkImports=Router();
const unavailable=(res)=>res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}});
const studentKey=z.string().trim().min(1).max(50);
async function studentsByScholarNumbers(rows){
  const numbers=[...new Set(rows.map(row=>row.scholar_number))], map=new Map();
  for(let i=0;i<numbers.length;i+=500){const {data,error}=await supabase.from('students').select('id,scholar_number').is('archived_at',null).in('scholar_number',numbers.slice(i,i+500));if(error)throw error;for(const student of data||[])map.set(student.scholar_number,student.id);}
  return map;
}
async function studentDetailsByScholarNumbers(rows){
  const numbers=[...new Set(rows.map(row=>row.scholar_number))],map=new Map();
  for(let i=0;i<numbers.length;i+=500){const {data,error}=await supabase.from('students').select('id,scholar_number,course_id,batch,barred_from_drives').is('archived_at',null).in('scholar_number',numbers.slice(i,i+500));if(error)throw error;for(const student of data||[])map.set(student.scholar_number,student);}
  return map;
}
function duplicatePairs(rows,key){const seen=new Set();for(let index=0;index<rows.length;index++){const id=`${rows[index][key]}:${rows[index].scholar_number}`;if(seen.has(id))return index+2;seen.add(id);}return null;}

bulkImports.post('/attendance',requireAdmin,async(req,res,next)=>{
  if(!configured)return unavailable(res);
  const parsed=z.object({rows:z.array(z.object({drive_id:z.uuid(),scholar_number:studentKey,attendance_status:z.enum(['present','absent','excused']),selection_status:z.enum(['selected','not_selected']).optional().default('not_selected')})).min(1).max(500)}).safeParse(req.body);
  if(!parsed.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Use 1 to 500 rows with drive_id, scholar_number, attendance_status (present, absent, or excused), and optional selection_status.',details:parsed.error.issues.slice(0,30).map(issue=>({row:Number(issue.path[1])+2,field:issue.path.slice(2).join('.'),message:issue.message}))}});
  const duplicate=duplicatePairs(parsed.data.rows,'drive_id');if(duplicate)return res.status(422).json({error:{code:'DUPLICATE_IMPORT_ROW',message:`Duplicate drive and student combination at row ${duplicate}.`}});
  try{
    const students=await studentDetailsByScholarNumbers(parsed.data.rows),unknown=[...new Set(parsed.data.rows.filter(row=>!students.has(row.scholar_number)).map(row=>row.scholar_number))];
    if(unknown.length)return res.status(422).json({error:{code:'UNKNOWN_SCHOLAR_NUMBERS',message:`Student scholar numbers were not found: ${unknown.slice(0,20).join(', ')}`}});
    const driveIds=[...new Set(parsed.data.rows.map(row=>row.drive_id))];
    const [courseEligibility,batchEligibility]=await Promise.all([
      supabase.from('drive_course_eligibility').select('drive_id,course_id').in('drive_id',driveIds),
      supabase.from('drive_batch_eligibility').select('drive_id,batch').in('drive_id',driveIds),
    ]);
    if(courseEligibility.error||batchEligibility.error)throw new Error('Drive eligibility could not be checked.');
    const coursesByDrive=new Map(),batchesByDrive=new Map();
    for(const item of courseEligibility.data||[]){const values=coursesByDrive.get(item.drive_id)||new Set();values.add(item.course_id);coursesByDrive.set(item.drive_id,values);}
    for(const item of batchEligibility.data||[]){const values=batchesByDrive.get(item.drive_id)||new Set();values.add(Number(item.batch));batchesByDrive.set(item.drive_id,values);}
    const notEligible=parsed.data.rows.filter(row=>{const student=students.get(row.scholar_number),courses=coursesByDrive.get(row.drive_id)||new Set(),batches=batchesByDrive.get(row.drive_id)||new Set();return student.barred_from_drives||courses.size>0&&!courses.has(student.course_id)||batches.size>0&&!batches.has(Number(student.batch));});
    if(notEligible.length)return res.status(422).json({error:{code:'STUDENT_NOT_ELIGIBLE',message:`These students do not meet the drive eligibility rules or are barred from drives: ${[...new Set(notEligible.map(row=>row.scholar_number))].slice(0,20).join(', ')}`}});
    const {data:existingRegistrations,error:registrationError}=await supabase.from('drive_registrations').select('drive_id,student_id').in('drive_id',driveIds);
    if(registrationError)throw new Error('Existing drive registrations could not be checked.');
    const registeredPairs=new Set((existingRegistrations||[]).map(row=>`${row.drive_id}:${row.student_id}`));
    const unregistered=parsed.data.rows.filter(row=>!registeredPairs.has(`${row.drive_id}:${students.get(row.scholar_number).id}`));
    if(unregistered.length)return res.status(422).json({error:{code:'REGISTRATION_REQUIRED',message:`Attendance import only updates existing registrations. Register these students first: ${[...new Set(unregistered.map(row=>row.scholar_number))].slice(0,20).join(', ')}`}});
    const values=parsed.data.rows.map(row=>({drive_id:row.drive_id,student_id:students.get(row.scholar_number).id,attendance_status:row.attendance_status,selection_status:row.selection_status}));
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
    const resultStatus={pending:'pending',selected:'passed',rejected:'failed',withdrawn:'withdrawn'};
    const values=parsed.data.rows.map(row=>({round_id:row.round_id,student_id:students.get(row.scholar_number),status:row.status,result_status:resultStatus[row.status],notes:row.notes,evaluated_by:req.user.id,decided_at:new Date().toISOString(),updated_by:req.user.id}));
    const {data,error}=await supabase.from('recruitment_progress').upsert(values,{onConflict:'round_id,student_id'}).select('id');
    if(error)return next(Object.assign(new Error('Result import failed. Check that round IDs exist.'),{status:422,code:'IMPORT_FAILED'}));
    const roundIds=[...new Set(parsed.data.rows.map(row=>row.round_id))];
    const {data:rounds,error:roundError}=await supabase.from('recruitment_rounds').select('id,process_id,round_order').in('id',roundIds);
    if(roundError)return next(Object.assign(new Error('Results were imported, but their rounds could not be reconciled.'),{status:500,code:'RESULT_RECONCILIATION_FAILED'}));
    const roundById=new Map((rounds||[]).map(round=>[round.id,round]));
    const affected=new Map();
    for(const row of parsed.data.rows){
      const round=roundById.get(row.round_id),studentId=students.get(row.scholar_number),result=resultStatus[row.status];
      if(!round)continue;
      if(result!=='passed')await resetLaterRoundProgress(round.process_id,round.round_order,studentId,req.user.id,round.id,result);
      affected.set(`${round.process_id}:${studentId}`,{processId:round.process_id,studentId,roundId:round.id,result});
    }
    for(const item of affected.values())await syncDriveOfferForStudent(item.processId,item.studentId,req.user.id,item.roundId,item.result);
    await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'recruitment.results.imported',entity_type:'recruitment_progress',metadata:{count:data?.length||0}});
    res.status(201).json({data:{imported:data?.length||0}});
  }catch(error){next(Object.assign(new Error('Could not resolve result students.'),{status:400,code:'IMPORT_FAILED'}));}
});
