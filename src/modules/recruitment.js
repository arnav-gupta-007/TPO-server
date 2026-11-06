import { Router } from 'express';
import { z } from 'zod';
import { supabase, configured } from '../config/supabase.js';
import { requirePermission } from '../middleware/auth.js';
import { withDerivedDriveStatuses } from './drive-status.js';

export const recruitment = Router();
const canRead = requirePermission('recruitment:read');
const canWrite = requirePermission('recruitment:write');
const canEditAttendance = (req,res,next) =>
  req.user?.role === 'admin' ||
  req.user?.permissions?.includes('recruitment:write') ||
  req.user?.permissions?.includes('recruitment:attendance')
    ? next()
    : res.status(403).json({error:{code:'FORBIDDEN',message:'You do not have permission to edit drive attendance.'}});
const canManageDrives = requirePermission('drives:write');
const processSchema = z.object({ organization_id: z.uuid(), name: z.string().trim().min(2).max(160), status: z.enum(['planning','active','completed','cancelled']).default('planning') });
const roundSchema = z.object({ name: z.string().trim().min(2).max(120), round_type: z.enum(['aptitude','technical','hr','group_discussion','other']).default('other'), scheduled_at: z.iso.datetime().nullable().optional() });
const roundPatchSchema = z.object({ name: z.string().trim().min(2).max(120).optional(), round_type: z.enum(['aptitude','technical','hr','group_discussion','other']).optional(), scheduled_at: z.iso.datetime().nullable().optional() }).refine(value=>Object.keys(value).length>0);
const configuredOr503=(req,res)=>!configured?res.status(503).json({error:{code:'SERVICE_NOT_CONFIGURED',message:'Database connection is not configured.'}}):null;
const fail=(message,code='QUERY_FAILED')=>Object.assign(new Error(message),{status:400,code});

export async function syncDriveOffersForProcess(processId,actorId){
  const {data:drives,error:driveError}=await supabase.from('campus_drives').select('id,organization_id,role,package_lpa,drive_date').eq('process_id',processId);
  if(driveError)throw fail('Could not load drives for the recruitment process');
  const driveIds=(drives||[]).map(drive=>drive.id);
  if(!driveIds.length)return;
  const {data:rounds,error:roundError}=await supabase.from('recruitment_rounds').select('id').eq('process_id',processId).order('round_order',{ascending:false}).limit(1);
  if(roundError)throw fail('Could not find the final recruitment round');
  const finalRound=rounds?.[0];
  let qualified=[];
  if(finalRound){
    const {data:progress,error:progressError}=await supabase.from('recruitment_progress').select('student_id').eq('round_id',finalRound.id).eq('result_status','passed');
    if(progressError)throw fail('Could not load students who passed the final round');
    const ids=[...new Set((progress||[]).map(row=>row.student_id))];
    if(ids.length){
      const {data:students,error:studentError}=await supabase.from('students').select('id').is('archived_at',null).in('id',ids);
      if(studentError)throw fail('Could not load final-round students');
      qualified=(students||[]).map(row=>row.id);
    }
  }
  const {error:deleteError}=await supabase.from('offers').delete().in('drive_id',driveIds);
  if(deleteError)throw fail('Could not clear existing drive offers');
  const entries=(drives||[]).flatMap(drive=>qualified.map(student_id=>({drive_id:drive.id,student_id,organization_id:drive.organization_id,offer_type:'full_time',status:'pending',role:drive.role,ctc_lpa:drive.package_lpa,offered_on:drive.drive_date})));
  for(let start=0;start<entries.length;start+=500){
    const {error}=await supabase.from('offers').insert(entries.slice(start,start+500));
    if(error)throw fail('Could not create offers for final-round pass students','OFFER_SYNC_FAILED');
  }
  await supabase.from('audit_logs').insert((drives||[]).map(drive=>({actor_id:actorId,action:'offers.rebuilt_after_round_edit',entity_type:'campus_drive',entity_id:drive.id,metadata:{process_id:processId,final_round_id:finalRound?.id||null,qualified_students:qualified.length}})));
}

export async function syncDriveOfferForStudent(processId,studentId,actorId,changedRoundId,result){
  const {data:drives,error:driveError}=await supabase.from('campus_drives').select('id,organization_id,role,package_lpa,drive_date').eq('process_id',processId);
  if(driveError)throw fail('Could not load drives for the recruitment process');
  const driveIds=(drives||[]).map(drive=>drive.id);
  if(!driveIds.length)return;
  const {data:rounds,error:roundError}=await supabase.from('recruitment_rounds').select('id').eq('process_id',processId).order('round_order',{ascending:false}).limit(1);
  if(roundError)throw fail('Could not find the final recruitment round');
  const finalRound=rounds?.[0];
  let passed=false;
  if(finalRound){
    const {data,error}=await supabase.from('recruitment_progress').select('student_id').eq('round_id',finalRound.id).eq('student_id',studentId).eq('result_status','passed').maybeSingle();
    if(error)throw fail('Could not verify the student’s final-round result');
    passed=Boolean(data);
  }
  const {data:removed,error:deleteError}=await supabase.from('offers').delete().eq('student_id',studentId).in('drive_id',driveIds).select('id');
  if(deleteError)throw fail('Could not clear the student’s existing drive offer');
  if(passed){
    const entries=(drives||[]).map(drive=>({drive_id:drive.id,student_id:studentId,organization_id:drive.organization_id,offer_type:'full_time',status:'pending',role:drive.role,ctc_lpa:drive.package_lpa,offered_on:drive.drive_date}));
    const {error}=await supabase.from('offers').insert(entries);
    if(error)throw fail('Could not create an offer for the final-round pass student','OFFER_SYNC_FAILED');
  }
  await supabase.from('audit_logs').insert({actor_id:actorId,action:passed?'offer.recreated_after_result_edit':'offer.removed_after_result_edit',entity_type:'student',entity_id:studentId,metadata:{changed_round_id:changedRoundId,new_result:result,removed_offer_ids:(removed||[]).map(row=>row.id),final_round_id:finalRound?.id||null}});
}

export async function resetLaterRoundProgress(processId,roundOrder,studentId,actorId,changedRoundId,result){
  const {data:laterRounds,error:laterRoundsError}=await supabase.from('recruitment_rounds').select('id').eq('process_id',processId).gt('round_order',roundOrder);
  if(laterRoundsError)throw fail('The result was saved, but later rounds could not be reset','DOWNSTREAM_RESET_FAILED');
  const laterRoundIds=(laterRounds||[]).map(round=>round.id);
  if(!laterRoundIds.length)return;
  const {data:resetRows,error:resetError}=await supabase.from('recruitment_progress').update({status:'pending',attendance_status:'pending',result_status:'pending',attendance_marked_by:null,attendance_marked_at:null,evaluated_by:null,decided_at:null,decision_reason:null,score:null,evaluator_feedback:null,updated_by:actorId,updated_at:new Date().toISOString()}).eq('student_id',studentId).in('round_id',laterRoundIds).select('id,round_id');
  if(resetError)throw fail('The result was saved, but later round results could not be reset','DOWNSTREAM_RESET_FAILED');
  if(resetRows?.length)await supabase.from('audit_logs').insert({actor_id:actorId,action:'recruitment.downstream_rounds.reset',entity_type:'student',entity_id:studentId,metadata:{changed_round_id:changedRoundId,new_result:result,reset_round_ids:[...new Set(resetRows.map(row=>row.round_id))]}});
}

const driveIdSchema=z.uuid();
const windowSchema=z.object({registration_opens_at:z.iso.datetime().nullable().optional(),registration_closes_at:z.iso.datetime(),reason:z.string().trim().min(5).max(1000)});

// Drive registration is deliberately handled here (and by the database RPC) rather than by
// the campus-drives listing UI. Client supplied time, eligibility, and placement claims are ignored.
recruitment.get('/drives/:driveId/registrations',canRead,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=driveIdSchema.safeParse(req.params.driveId);if(!id.success)return res.status(422).json({error:{code:'INVALID_ID',message:'Drive ID is invalid.'}});
  const {data,error}=await supabase.from('drive_registrations').select('id,drive_id,student_id,registration_status,registered_at,students(id,full_name,scholar_number,email,batch,cgpa,placement_status,courses(name))').eq('drive_id',id.data).order('registered_at',{ascending:false}).limit(5000);
  if(error)return next(fail('Could not load drive registrations'));
  res.json({data:data||[]});
});

recruitment.get('/drives/:driveId/activity',canRead,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=driveIdSchema.safeParse(req.params.driveId);if(!id.success)return res.status(422).json({error:{code:'INVALID_ID',message:'Drive ID is invalid.'}});
  const {data,error}=await supabase.from('audit_logs').select('id,action,entity_type,entity_id,metadata,created_at,profiles:actor_id(full_name)').eq('entity_type','campus_drive').eq('entity_id',id.data).order('created_at',{ascending:false}).limit(100);
  if(error)return next(fail('Could not load drive activity'));res.json({data:data||[]});
});

recruitment.post('/drives/:driveId/process',canManageDrives,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=driveIdSchema.safeParse(req.params.driveId);if(!id.success)return res.status(422).json({error:{code:'INVALID_ID',message:'Drive ID is invalid.'}});
  const {data,error}=await supabase.rpc('create_drive_recruitment_process',{p_drive_id:id.data,p_actor_id:req.user.id});
  if(error)return next(fail(error.message||'Could not create a recruitment process for this drive','PROCESS_CREATE_FAILED'));
  res.status(201).json({data});
});

recruitment.patch('/drives/:driveId/registration-window',canManageDrives,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=driveIdSchema.safeParse(req.params.driveId),body=windowSchema.safeParse(req.body);
  if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Provide a closing time and a reason of at least five characters.'}});
  const opens=body.data.registration_opens_at??null;
  if(opens&&new Date(opens)>=new Date(body.data.registration_closes_at))return res.status(422).json({error:{code:'INVALID_WINDOW',message:'The opening time must be before the closing time.'}});
  const {data,error}=await supabase.rpc('update_drive_registration_window',{p_drive_id:id.data,p_opens_at:opens,p_update_opens:body.data.registration_opens_at!==undefined,p_closes_at:body.data.registration_closes_at,p_actor_id:req.user.id,p_reason:body.data.reason});
  if(error)return next(fail(error.message||'Could not update registration window','UPDATE_FAILED'));
  res.json({data});
});

recruitment.post('/drives/:driveId/late-registration',canManageDrives,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=driveIdSchema.safeParse(req.params.driveId),body=z.object({student_id:z.uuid(),reason:z.string().trim().min(5).max(1000)}).safeParse(req.body);
  if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Choose a student and provide a reason.'}});
  const {data,error}=await supabase.rpc('register_late_for_campus_drive',{p_drive_id:id.data,p_student_id:body.data.student_id,p_actor_id:req.user.id,p_reason:body.data.reason});
  if(error){const duplicate=error.code==='23505';return res.status(duplicate?409:422).json({error:{code:duplicate?'ALREADY_REGISTERED':'REGISTRATION_REJECTED',message:error.message||'Could not register student'}});}
  res.status(201).json({data});
});

recruitment.post('/drives/:driveId/register',canManageDrives,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=driveIdSchema.safeParse(req.params.driveId),body=z.object({student_id:z.uuid()}).safeParse(req.body);
  if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Choose a valid student.'}});
  const {data,error}=await supabase.rpc('register_for_campus_drive',{p_drive_id:id.data,p_student_id:body.data.student_id});
  if(error){const duplicate=error.code==='23505';return res.status(duplicate?409:422).json({error:{code:duplicate?'ALREADY_REGISTERED':'REGISTRATION_REJECTED',message:error.message||'Registration could not be completed.'}});}
  res.status(201).json({data});
});

recruitment.post('/drives/:driveId/bulk-register',canManageDrives,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=driveIdSchema.safeParse(req.params.driveId),body=z.object({scholar_numbers:z.array(z.string().trim().min(1).max(50)).min(1).max(500)}).safeParse(req.body);
  if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Provide 1 to 500 scholar numbers.'}});
  const scholars=body.data.scholar_numbers.map(value=>value.trim()),seen=new Set();
  const duplicate=scholars.find(value=>{const key=value.toLowerCase();if(seen.has(key))return true;seen.add(key);return false;});
  if(duplicate)return res.status(422).json({error:{code:'DUPLICATE_IMPORT_ROW',message:`Scholar number ${duplicate} appears more than once.`}});
  try{
    const {data:students,error:studentError}=await supabase.from('students').select('id,scholar_number').is('archived_at',null).in('scholar_number',scholars);
    if(studentError)return next(fail('Could not verify the uploaded students'));
    const studentByScholar=new Map((students||[]).map(student=>[student.scholar_number,student]));
    const ids=(students||[]).map(student=>student.id);
    const [eligibleResult,registeredResult]=await Promise.all([
      ids.length?supabase.from('drive_eligible_students').select('student_id').eq('drive_id',id.data).eq('status','eligible').in('student_id',ids):Promise.resolve({data:[],error:null}),
      ids.length?supabase.from('drive_registrations').select('student_id').eq('drive_id',id.data).in('student_id',ids):Promise.resolve({data:[],error:null}),
    ]);
    if(eligibleResult.error||registeredResult.error)return next(fail('Could not verify drive eligibility or existing registrations'));
    const eligible=new Set((eligibleResult.data||[]).map(row=>row.student_id)),registered=new Set((registeredResult.data||[]).map(row=>row.student_id));
    const items=[];
    for(const scholar_number of scholars){
      const student=studentByScholar.get(scholar_number);
      if(!student){items.push({scholar_number,status:'rejected',reason:'Student not found or archived.'});continue;}
      if(registered.has(student.id)){items.push({scholar_number,status:'rejected',reason:'Already registered for this drive.'});continue;}
      if(!eligible.has(student.id)){items.push({scholar_number,status:'rejected',reason:'Not on this drive’s confirmed eligible list.'});continue;}
      const {error}=await supabase.rpc('register_for_campus_drive',{p_drive_id:id.data,p_student_id:student.id});
      if(error){items.push({scholar_number,status:'rejected',reason:error.message||'Registration could not be completed.'});continue;}
      registered.add(student.id);items.push({scholar_number,status:'registered',reason:'Registered after eligibility and drive-window checks.'});
    }
    res.json({data:{items,registered:items.filter(item=>item.status==='registered').length,rejected:items.filter(item=>item.status==='rejected').length}});
  }catch(error){next(error);}
});

const eligibilitySchema=z.object({course_ids:z.array(z.uuid()).max(200).default([]),batches:z.array(z.number().int().min(1950).max(2100)).max(50).default([]),specializations:z.array(z.string().trim().min(1).max(120)).max(300).default([]),min_cgpa:z.number().min(0).max(10).nullable().optional(),max_cgpa:z.number().min(0).max(10).nullable().optional(),min_class_10_percentage:z.number().min(0).max(100).nullable().optional(),min_class_12_percentage:z.number().min(0).max(100).nullable().optional(),min_graduation_percentage:z.number().min(0).max(100).nullable().optional(),max_active_backlogs:z.number().int().min(0).nullable().optional(),max_historical_backlogs:z.number().int().min(0).nullable().optional(),max_drives_registered:z.number().int().min(0).nullable().optional(),max_offers:z.number().int().min(0).nullable().optional(),allowed_placement_statuses:z.array(z.enum(['unplaced','placed','internship','opted_out','debarred'])).min(1).default(['unplaced']),exclude_students_with_offers:z.boolean().default(false),manual_overrides:z.array(z.object({student_id:z.uuid(),status:z.enum(['eligible','excluded']),reason:z.string().trim().min(5).max(1000)})).max(1000).default([])});
recruitment.get('/drives/:driveId/eligibility/saved',canRead,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=driveIdSchema.safeParse(req.params.driveId);
  if(!id.success)return res.status(422).json({error:{code:'INVALID_ID',message:'Drive ID is invalid.'}});
  const {data,error}=await supabase.from('drive_eligible_students')
    .select('student_id,status,eligibility_source,override_reason,decided_at,students(id,full_name,scholar_number,email,batch,courses(name))')
    .eq('drive_id',id.data).eq('status','eligible').limit(5000);
  if(error)return next(fail('Could not load the saved eligible students'));
  res.json({data:data||[]});
});
recruitment.get('/drives/:driveId/eligibility/rules',canRead,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=driveIdSchema.safeParse(req.params.driveId);
  if(!id.success)return res.status(422).json({error:{code:'INVALID_ID',message:'Drive ID is invalid.'}});
  const [rule,courses,batches,specializations,overrides]=await Promise.all([
    supabase.from('drive_eligibility_rules').select('min_cgpa,max_cgpa,min_class_10_percentage,min_class_12_percentage,min_graduation_percentage,max_active_backlogs,max_historical_backlogs,max_drives_registered,max_offers,allowed_placement_statuses,exclude_students_with_offers').eq('drive_id',id.data).maybeSingle(),
    supabase.from('drive_course_eligibility').select('course_id').eq('drive_id',id.data),
    supabase.from('drive_batch_eligibility').select('batch').eq('drive_id',id.data),
    supabase.from('drive_specialization_eligibility').select('specialization').eq('drive_id',id.data),
    supabase.from('drive_eligible_students').select('student_id,eligibility_source,override_reason').eq('drive_id',id.data).in('eligibility_source',['manual_include','manual_exclude']),
  ]);
  if([rule,courses,batches,specializations,overrides].some(result=>result.error))return next(fail('Could not load the saved eligibility rules'));
  const saved=rule.data||{};
  res.json({data:{...saved,course_ids:(courses.data||[]).map(row=>row.course_id),batches:(batches.data||[]).map(row=>Number(row.batch)),specializations:(specializations.data||[]).map(row=>row.specialization),manual_overrides:(overrides.data||[]).map(row=>({student_id:row.student_id,status:row.eligibility_source==='manual_include'?'eligible':'excluded',reason:row.override_reason||'Previously saved manual override'})),allowed_placement_statuses:saved.allowed_placement_statuses||['unplaced'],exclude_students_with_offers:saved.exclude_students_with_offers??false}});
});
async function calculateEligibility(driveId,rules){
  const [students,existing,offers,registrations]=await Promise.all([
    supabase.from('students').select('id,full_name,scholar_number,email,batch,course_id,specialization,cgpa,class_10_percentage,class_12_percentage,graduation_percentage,active_backlogs,historical_backlogs,placement_status,barred_from_drives,archived_at,courses(name)').order('full_name').limit(10000),
    supabase.from('drive_eligible_students').select('student_id,status,eligibility_source,override_reason').eq('drive_id',driveId),
    supabase.from('offers').select('student_id').in('status',['pending','accepted']).limit(10000),
    supabase.from('drive_registrations').select('student_id').eq('registration_status','registered').neq('drive_id',driveId).limit(10000),
  ]);
  if([students,existing,offers,registrations].some(x=>x.error))throw fail('Could not calculate drive eligibility');
  const courseSet=new Set(rules.course_ids||[]),batchSet=new Set((rules.batches||[]).map(Number)),specSet=new Set(rules.specializations||[]),overrideMap=new Map((existing.data||[]).filter(x=>['manual_include','manual_exclude'].includes(x.eligibility_source)).map(x=>[x.student_id,x]));
  const offerCounts=new Map();for(const offer of offers.data||[])offerCounts.set(offer.student_id,(offerCounts.get(offer.student_id)||0)+1);const registrationCounts=new Map();for(const registration of registrations.data||[])registrationCounts.set(registration.student_id,(registrationCounts.get(registration.student_id)||0)+1);const offerStudents=new Set(offerCounts.keys());const rows=(students.data||[]).map(s=>{const reasons=[];if(s.archived_at)reasons.push('Archived student');if(s.barred_from_drives)reasons.push('Barred from drives');if(!rules.allowed_placement_statuses.includes(s.placement_status))reasons.push(`Placement status: ${s.placement_status||'unknown'}`);if(rules.exclude_students_with_offers&&offerStudents.has(s.id))reasons.push('Has a pending or accepted offer');if(courseSet.size&&!courseSet.has(s.course_id))reasons.push('Course is not selected');if(batchSet.size&&!batchSet.has(Number(s.batch)))reasons.push('Graduation batch is not selected');if(specSet.size&&!specSet.has(s.specialization))reasons.push('Specialization is not selected');
    const checks=[['cgpa',rules.min_cgpa,'min','CGPA'],['cgpa',rules.max_cgpa,'max','CGPA'],['class_10_percentage',rules.min_class_10_percentage,'min','Class 10 percentage'],['class_12_percentage',rules.min_class_12_percentage,'min','Class 12 percentage'],['graduation_percentage',rules.min_graduation_percentage,'min','Graduation percentage'],['active_backlogs',rules.max_active_backlogs,'max','Active backlogs'],['historical_backlogs',rules.max_historical_backlogs,'max','Historical backlogs']];for(const [field,limit,kind,label]of checks){if(limit==null)continue;const value=s[field];if(value==null)reasons.push(`${label} unknown`);else if(kind==='min'&&Number(value)<limit||kind==='max'&&Number(value)>limit)reasons.push(`${label} does not meet limit`);}
    const baseReasons=[...reasons],override=overrideMap.get(s.id);let eligibleBeforePolicy=baseReasons.length===0;if(override?.eligibility_source==='manual_include')eligibleBeforePolicy=true;if(s.archived_at||s.barred_from_drives)eligibleBeforePolicy=false;const policyReasons=[];if(rules.max_drives_registered!=null&&(registrationCounts.get(s.id)||0)>=rules.max_drives_registered)policyReasons.push('Reached maximum registered drives');if(rules.max_offers!=null&&(offerCounts.get(s.id)||0)>=rules.max_offers)policyReasons.push('Reached maximum offers');let eligible=eligibleBeforePolicy&&policyReasons.length===0;if(override?.eligibility_source==='manual_include')eligible=eligibleBeforePolicy;if(override?.eligibility_source==='manual_exclude')eligible=false;if(s.archived_at||s.barred_from_drives)eligible=false;return {...s,eligible,eligible_before_college_policy:eligibleBeforePolicy,reasons:[...baseReasons,...policyReasons],college_policy_reasons:policyReasons,override};});
  return rows;
}

recruitment.post('/drives/:driveId/eligibility/preview',canManageDrives,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=driveIdSchema.safeParse(req.params.driveId),body=eligibilitySchema.safeParse(req.body);if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Review the eligibility criteria.'}});
  try{const rows=await calculateEligibility(id.data,body.data),overrides=new Map(body.data.manual_overrides.map(x=>[x.student_id,x]));for(const row of rows){const override=overrides.get(row.id);if(override){if(override.status==='eligible')row.eligible_before_college_policy=!row.archived_at&&!row.barred_from_drives;row.eligible=override.status==='eligible'&&!row.archived_at&&!row.barred_from_drives;row.override={eligibility_source:override.status==='eligible'?'manual_include':'manual_exclude',override_reason:override.reason};}}const candidates=rows.filter(row=>row.eligible_before_college_policy);res.json({data:{total:candidates.length,eligible:candidates.filter(x=>x.eligible).length,items:candidates}});}catch(e){next(e);}
});

recruitment.put('/drives/:driveId/eligibility',canManageDrives,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=driveIdSchema.safeParse(req.params.driveId),body=eligibilitySchema.safeParse(req.body);if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Review the eligibility criteria.'}});
  try{const rows=await calculateEligibility(id.data,body.data),criteria=body.data;const rule={min_cgpa:criteria.min_cgpa??null,max_cgpa:criteria.max_cgpa??null,min_class_10_percentage:criteria.min_class_10_percentage??null,min_class_12_percentage:criteria.min_class_12_percentage??null,min_graduation_percentage:criteria.min_graduation_percentage??null,max_active_backlogs:criteria.max_active_backlogs??null,max_historical_backlogs:criteria.max_historical_backlogs??null,max_drives_registered:criteria.max_drives_registered??null,max_offers:criteria.max_offers??null,allowed_placement_statuses:criteria.allowed_placement_statuses,exclude_students_with_offers:criteria.exclude_students_with_offers,course_ids:criteria.course_ids,batches:criteria.batches,specializations:criteria.specializations};
    const overrides=new Map(criteria.manual_overrides.map(row=>[row.student_id,row]));const decisions=rows.map(row=>{const override=overrides.get(row.id);const eligible=override?override.status==='eligible'&&!row.archived_at&&!row.barred_from_drives:row.eligible;return {student_id:row.id,status:eligible?'eligible':'excluded',eligibility_source:override?(override.status==='eligible'?'manual_include':'manual_exclude'):'calculated',override_reason:override?.reason||null,decision_reasons:override?[{reason:override.reason}]:row.reasons,rules_snapshot:rule};});
    const {data,error}=await supabase.rpc('save_drive_eligibility',{p_drive_id:id.data,p_rules:rule,p_course_ids:criteria.course_ids,p_batches:criteria.batches,p_specializations:criteria.specializations,p_decisions:decisions,p_actor_id:req.user.id});
    if(error)return next(fail(error.message||'Could not save the confirmed eligible list','ELIGIBILITY_SAVE_FAILED'));
    res.json({data});
  }catch(e){next(e);}
});

recruitment.delete('/drives/:driveId/eligibility',canManageDrives,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=driveIdSchema.safeParse(req.params.driveId);
  if(!id.success)return res.status(422).json({error:{code:'INVALID_ID',message:'Drive ID is invalid.'}});
  const {data,error}=await supabase.rpc('skip_drive_setup_step',{p_drive_id:id.data,p_step:'eligibility',p_actor_id:req.user.id});
  if(error){if(error.code==='P0002')return res.status(404).json({error:{code:'NOT_FOUND',message:'Campus drive not found.'}});if(error.code==='PGRST202'||error.code==='42883')return res.status(503).json({error:{code:'DRIVE_SETUP_SKIP_MIGRATION_REQUIRED',message:'Apply migration 020_skip_drive_setup_step.sql before skipping drive setup steps.'}});return next(fail('Could not clear the drive eligibility data','ELIGIBILITY_CLEAR_FAILED'));}
  res.json({data});
});

recruitment.get('/options',canRead,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const [organizations,initialStudents]=await Promise.all([
    supabase.from('organizations').select('id,name').is('archived_at',null).order('name'),
    supabase.from('students').select('id,full_name,scholar_number,email,batch,course_id,specialization,cgpa,class_10_percentage,class_12_percentage,graduation_percentage,active_backlogs,historical_backlogs,placement_status,barred_from_drives,courses(name)').is('archived_at',null).order('full_name').limit(2000),
  ]);
  let students=initialStudents,eligibilitySchemaReady=true;
  if(students.error&&/active_backlogs|historical_backlogs|column.*(does not exist|schema cache)/i.test(students.error.message||'')){
    eligibilitySchemaReady=false;
    students=await supabase.from('students').select('id,full_name,scholar_number,email,batch,course_id,specialization,cgpa,class_10_percentage,class_12_percentage,graduation_percentage,placement_status,barred_from_drives,courses(name)').is('archived_at',null).order('full_name').limit(2000);
  }
  if(organizations.error||students.error)return next(fail('Recruitment options query failed'));
  res.json({data:{organizations:organizations.data||[],students:students.data||[],eligibility_schema_ready:eligibilitySchemaReady}});
});

recruitment.get('/',canRead,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const {data,error}=await supabase.from('recruitment_processes').select('id,name,status,created_at,organization_id,organizations(id,name),recruitment_rounds(id,name,round_order,round_type,scheduled_at,recruitment_progress(id,status,student_id))').order('created_at',{ascending:false}).limit(200);
  if(error)return next(fail('Could not load recruitment processes'));
  const processIds=(data||[]).map(process=>process.id);
  let driveStatusByProcess=new Map();
  if(processIds.length){
    const {data:drives,error:driveError}=await supabase.from('campus_drives').select('id,process_id,drive_date,drive_registrations(id,attendance_status)').in('process_id',processIds);
    if(driveError)return next(fail('Could not load derived drive statuses'));
    try{
      const derivedDrives=await withDerivedDriveStatuses(drives||[]);
      driveStatusByProcess=new Map(derivedDrives.map(drive=>[drive.process_id,drive.status]));
    }catch(statusError){return next(statusError);}
  }
  const rows=(data||[]).map(process=>({...process,drive_status:driveStatusByProcess.get(process.id)||null,recruitment_rounds:[...(process.recruitment_rounds||[])].sort((a,b)=>a.round_order-b.round_order).map(round=>({...round,counts:(round.recruitment_progress||[]).reduce((acc,row)=>({...acc,[row.status]:(acc[row.status]||0)+1}),{})}))}));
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
  try{await syncDriveOffersForProcess(id.data,req.user.id);}catch(syncError){return next(syncError);}
  res.status(201).json({data:{...data,counts:{}}});
});

recruitment.delete('/:id/rounds',canWrite,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=z.uuid().safeParse(req.params.id);
  if(!id.success)return res.status(422).json({error:{code:'INVALID_ID',message:'Recruitment process ID is invalid.'}});
  const {data,error}=await supabase.rpc('skip_drive_setup_step',{p_process_id:id.data,p_step:'rounds',p_actor_id:req.user.id});
  if(error){if(error.code==='P0002')return res.status(404).json({error:{code:'NOT_FOUND',message:'Recruitment process not found.'}});if(error.code==='PGRST202'||error.code==='42883')return res.status(503).json({error:{code:'DRIVE_SETUP_SKIP_MIGRATION_REQUIRED',message:'Apply migration 020_skip_drive_setup_step.sql before skipping drive setup steps.'}});return next(fail('Could not clear the recruitment rounds','ROUND_CLEAR_FAILED'));}
  res.json({data});
});

recruitment.patch('/rounds/:roundId',canWrite,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=z.uuid().safeParse(req.params.roundId),body=roundPatchSchema.safeParse(req.body);
  if(!id.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Check the interview round details.'}});
  const {data,error}=await supabase.from('recruitment_rounds').update(body.data).eq('id',id.data).select().maybeSingle();
  if(error)return next(fail('Could not update interview round','UPDATE_FAILED'));
  if(!data)return res.status(404).json({error:{code:'NOT_FOUND',message:'Interview round not found.'}});
  try{await syncDriveOffersForProcess(data.process_id,req.user.id);}catch(syncError){return next(syncError);}
  res.json({data});
});

recruitment.delete('/rounds/:roundId',canWrite,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=z.uuid().safeParse(req.params.roundId);
  if(!id.success)return res.status(422).json({error:{code:'INVALID_ID',message:'Interview round ID is invalid.'}});
  const {data,error}=await supabase.rpc('delete_recruitment_round',{p_round_id:id.data,p_actor_id:req.user.id});
  if(error){if(error.code==='P0002')return res.status(404).json({error:{code:'NOT_FOUND',message:'Interview round not found.'}});if(error.code==='PGRST202'||error.code==='42883')return res.status(503).json({error:{code:'ROUND_DELETE_MIGRATION_REQUIRED',message:'Apply migration 021_recruitment_round_delete.sql before deleting a round.'}});return next(fail('Could not delete the recruitment round','ROUND_DELETE_FAILED'));}
  try{await syncDriveOffersForProcess(data.process_id,req.user.id);}catch(syncError){return next(syncError);}
  res.json({data});
});

recruitment.get('/rounds/:roundId/students',canRead,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const id=z.uuid().safeParse(req.params.roundId);
  if(!id.success)return res.status(422).json({error:{code:'INVALID_ID',message:'Interview round ID is invalid.'}});
  const {data:round}=await supabase.from('recruitment_rounds').select('process_id,round_order').eq('id',id.data).maybeSingle();
  const {data:drive}=round?await supabase.from('campus_drives').select('id').eq('process_id',round.process_id).maybeSingle():{data:null};
  let candidateIds=null;
  if(drive){const {data:regs,error:regError}=await supabase.from('drive_registrations').select('student_id').eq('drive_id',drive.id).eq('registration_status','registered');if(regError)return next(fail('Could not load registered round participants'));candidateIds=(regs||[]).map(x=>x.student_id);}
  if(round?.round_order>1){
    const {data:previous,error:previousError}=await supabase.from('recruitment_rounds').select('id').eq('process_id',round.process_id).eq('round_order',round.round_order-1).maybeSingle();
    if(previousError)return next(fail('Could not load the previous recruitment round'));
    if(!previous){candidateIds=[];}
    else{
      const {data:passed,error:passedError}=await supabase.from('recruitment_progress').select('student_id').eq('round_id',previous.id).eq('result_status','passed');
      if(passedError)return next(fail('Could not load students who passed the previous round'));
      const passedIds=(passed||[]).map(row=>row.student_id);
      candidateIds=candidateIds===null?passedIds:candidateIds.filter(studentId=>passedIds.includes(studentId));
    }
  }
  const [students,progress]=await Promise.all([
    (()=>{let q=supabase.from('students').select('id,full_name,scholar_number,email,batch,courses(name)').is('archived_at',null).order('full_name').limit(2000);if(candidateIds!==null)q=candidateIds.length?q.in('id',candidateIds):q.eq('id','00000000-0000-0000-0000-000000000000');return q;})(),
    supabase.from('recruitment_progress').select('student_id,status,attendance_status,result_status,notes,evaluator_feedback,score,updated_at').eq('round_id',id.data),
  ]);
  if(students.error||progress.error)return next(fail('Could not load round candidates'));
  const byStudent=new Map((progress.data||[]).map(row=>[row.student_id,row]));
  const search=String(req.query.search||'').trim().toLowerCase();
  const rows=(students.data||[]).filter(student=>!search||`${student.full_name} ${student.scholar_number} ${student.email||''}`.toLowerCase().includes(search)).map(student=>({ ...student, progress:byStudent.get(student.id)||null }));
  res.json({data:{items:rows,total:rows.length,counts:rows.reduce((acc,row)=>{const key=row.progress?.status||'not_started';acc[key]=(acc[key]||0)+1;return acc;},{})}});
});

recruitment.put('/rounds/:roundId/students/:studentId/attendance',canEditAttendance,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const roundId=z.uuid().safeParse(req.params.roundId),studentId=z.uuid().safeParse(req.params.studentId),body=z.object({attendance_status:z.enum(['pending','present','absent','excused'])}).strict().safeParse(req.body);
  if(!roundId.success||!studentId.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Choose a valid attendance status.'}});
  const {data:round,error:roundError}=await supabase.from('recruitment_rounds').select('id').eq('id',roundId.data).maybeSingle();
  if(roundError)return next(fail('Could not load this recruitment round'));
  if(!round)return res.status(404).json({error:{code:'NOT_FOUND',message:'Recruitment round was not found.'}});
  const {data:prior,error:priorError}=await supabase.from('recruitment_progress').select('id,attendance_status,result_status').eq('round_id',roundId.data).eq('student_id',studentId.data).maybeSingle();
  if(priorError)return next(fail('Could not load the current attendance record'));
  if(body.data.attendance_status==='absent'&&prior?.result_status&&prior.result_status!=='pending')return res.status(409).json({error:{code:'ROUND_RESULT_EXISTS',message:'A round result already exists. Ask a recruitment manager to update the result before marking this student absent.'}});
  const {data,error}=await supabase.from('recruitment_progress').upsert({round_id:roundId.data,student_id:studentId.data,attendance_status:body.data.attendance_status,attendance_marked_by:req.user.id,attendance_marked_at:new Date().toISOString(),updated_by:req.user.id},{onConflict:'round_id,student_id'}).select().single();
  if(error)return next(fail('Could not save attendance','UPDATE_FAILED'));
  await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'recruitment.attendance_updated',entity_type:'recruitment_progress',entity_id:data.id,metadata:{round_id:roundId.data,student_id:studentId.data,previous:prior?.attendance_status||'pending',next:body.data.attendance_status}});
  res.json({data});
});

recruitment.put('/rounds/:roundId/students/:studentId',canWrite,async(req,res,next)=>{
  if(configuredOr503(req,res))return;
  const roundId=z.uuid().safeParse(req.params.roundId),studentId=z.uuid().safeParse(req.params.studentId),body=z.object({status:z.enum(['pending','selected','rejected','withdrawn']).optional(),attendance_status:z.enum(['pending','present','absent','excused']).optional(),result_status:z.enum(['pending','passed','failed','on_hold','withdrawn']).optional(),notes:z.string().max(2000).optional(),evaluator_feedback:z.string().max(4000).optional(),score:z.number().min(0).max(1000).nullable().optional(),reason:z.string().trim().min(5).max(1000).optional()}).refine(value=>Boolean(value.status||value.attendance_status||value.result_status||value.notes||value.evaluator_feedback!==undefined||value.score!==undefined)).safeParse(req.body);
  if(!roundId.success||!studentId.success||!body.success)return res.status(422).json({error:{code:'VALIDATION_ERROR',message:'Choose valid attendance or round result values.'}});
  const {data:currentRound,error:currentRoundError}=await supabase.from('recruitment_rounds').select('id,process_id,round_order').eq('id',roundId.data).maybeSingle();
  if(currentRoundError)return next(fail('Could not load this recruitment round'));
  if(!currentRound)return res.status(404).json({error:{code:'NOT_FOUND',message:'Recruitment round was not found.'}});
  const {data:prior}=await supabase.from('recruitment_progress').select('attendance_status,result_status').eq('round_id',roundId.data).eq('student_id',studentId.data).maybeSingle();
  const resetResultForAbsence=body.data.attendance_status==='absent';
  const nextResult=resetResultForAbsence?'pending':body.data.result_status||(body.data.status?({selected:'passed',rejected:'failed',withdrawn:'withdrawn',pending:'pending'}[body.data.status]):undefined);
  if(nextResult&&nextResult!=='pending'&&(body.data.attendance_status??prior?.attendance_status)!=='present')return res.status(422).json({error:{code:'ATTENDANCE_REQUIRED',message:'Mark this student present before entering a round result.'}});
  if(nextResult&&['passed','failed','withdrawn'].includes(nextResult)){
    if(currentRound.round_order>1){const {data:previous,error:previousError}=await supabase.from('recruitment_rounds').select('id').eq('process_id',currentRound.process_id).eq('round_order',currentRound.round_order-1).maybeSingle();if(previousError)return next(fail('Could not load the previous recruitment round'));if(previous){const {data:progress,error:progressError}=await supabase.from('recruitment_progress').select('result_status').eq('round_id',previous.id).eq('student_id',studentId.data).maybeSingle();if(progressError)return next(fail('Could not load the previous round result'));if(progress?.result_status!=='passed')return res.status(409).json({error:{code:'ROUND_PROGRESSION_BLOCKED',message:'Only students who passed the previous round can be evaluated in this round.'}});}}
  }
  const record={round_id:roundId.data,student_id:studentId.data,...(body.data.status&&!resetResultForAbsence?{status:body.data.status}:{}),...(body.data.attendance_status?{attendance_status:body.data.attendance_status,attendance_marked_by:req.user.id,attendance_marked_at:new Date().toISOString()}:{}),...(nextResult?{result_status:nextResult,evaluated_by:resetResultForAbsence?null:req.user.id,decided_at:resetResultForAbsence?null:new Date().toISOString(),decision_reason:resetResultForAbsence?null:body.data.reason||null}:{}),...(body.data.notes!==undefined?{notes:body.data.notes}:{}),...(body.data.evaluator_feedback!==undefined?{evaluator_feedback:body.data.evaluator_feedback}:{}),...(body.data.score!==undefined?{score:body.data.score}:{}),...(resetResultForAbsence?{status:'pending',score:null,evaluator_feedback:null}:{}),updated_by:req.user.id};
  const {data,error}=await supabase.from('recruitment_progress').upsert(record,{onConflict:'round_id,student_id'}).select().single();
  if(error)return next(fail('Could not save round attendance or result','UPDATE_FAILED'));
  if(Boolean(nextResult)&&nextResult!=='passed'){
    try{await resetLaterRoundProgress(currentRound.process_id,currentRound.round_order,studentId.data,req.user.id,roundId.data,nextResult);}catch(resetError){return next(resetError);}
  }
  if(nextResult){try{await syncDriveOfferForStudent(currentRound.process_id,studentId.data,req.user.id,roundId.data,nextResult);}catch(syncError){return next(syncError);}}
  if(prior&&body.data.attendance_status&&body.data.attendance_status!==prior.attendance_status)await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'recruitment.attendance_corrected',entity_type:'recruitment_progress',entity_id:data.id,metadata:{round_id:roundId.data,student_id:studentId.data,previous:prior.attendance_status,next:body.data.attendance_status,reason:body.data.reason}});
  if(nextResult&&prior?.result_status!==nextResult)await supabase.from('audit_logs').insert({actor_id:req.user.id,action:'recruitment.round_result_updated',entity_type:'recruitment_progress',entity_id:data.id,metadata:{round_id:roundId.data,student_id:studentId.data,previous:prior?.result_status||'pending',next:nextResult,reason:resetResultForAbsence?'Attendance changed to absent':body.data.reason||null}});
  res.json({data});
});
